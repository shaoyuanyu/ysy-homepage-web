import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type ConsoleMessage, type Locator, type Page } from "@playwright/test";
import { TOTP } from "otpauth";

/**
 * 全站冒烟测试：核心页面 200 + 关键内容渲染 + 旧链接 301 + 关键资源可用。
 * 通过 E2E_BASE_URL 在本地（localhost）或线上（https://shaoyuanyu.cn）运行。
 */

/**
 * ⚠ **超时预算（CD 与本地的网络差异）**：CD 的 Smoke Test 跑在海外 runner 上、
 *   站点在国内 VPS，单次整页导航约 1s（本地约 0.1s），故用例耗时近似与
 *   「整页导航次数」成正比。**凡是跨 ≥12 次导航的用例都标了 `test.slow()`**
 *   （30s → 90s）：这不是掩盖问题，而是「遍历 N 条路由」这类结构性成本在跨海
 *   链路上必然放大。新增此类用例时同样标 slow，或先把导航次数压下来。
 *
 *   反面教材：字体「跨中/英同族」用例曾对「3 对页面 × 5 个选择器」逐个导航
 *   （30 次）——本地全绿、CD 必红（30s 超时）。同类成本高但不该盲加 slow 的
 *   场景：能用**一次导航 + 一次 evaluate** 取代「逐元素导航」的，先重构。
 */

/**
 * 单次等待 hydration 的超时（ms）。
 * 本站 hydration 实测约 2s（CI runner；本机 ~0.1s），8s 留了 4 倍余量。
 */
const HYDRATION_TIMEOUT_MS = 8_000;

/**
 * 等待客户端 hydration 完成（React 合成事件已挂载）。
 *
 * ⚠ **任何 click / fill 之前都必须先等它**：SSR 出的 HTML 在 `domcontentloaded`
 * 时已完整可见，但此刻 React 还没接管 DOM，此时派发的交互会被**静默丢弃**——
 * Playwright 的 click / fill 自身会正常返回（元素确实可见可点），失败会延后到
 * 后面的断言，表现为「URL 没变」「菜单没弹开」「元素找不到」，极难归因。
 * 本机（离 VPS 近）hydration ≈ DCL + 100ms，恰好盖住该窗口，测试侥幸全过；
 * CI runner 在海外、站点在国内 VPS，JS chunk 晚到数秒，故 CD Smoke Test 必红。
 * 复现方式：用 `page.route` 拦截 `_next/static/chunks` 下的 JS chunk 并加 2.5s
 * 延迟，`domcontentloaded` 后立刻 `fill("CVPR")` → URL 永不更新（与 CD 报错一致）。
 * 就绪信号由 `components/providers.tsx` 在挂载（= hydration 提交）后置位。
 *
 * ⚠ **允许「重新整页加载一次」**：CI 上出现过单次加载 20s 内不完成的情况
 *   （同一轮里同一条路由此前只用 ~2s 就完成、且本地在同等条件下连跑 9 次全过 →
 *   属**偶发停滞**而非代码缺陷，怀疑与浏览器↔Node 之间的 keep-alive 连接复用竞态
 *   有关：SSR 已返回、后续静态资源请求卡住）。此时重新整页加载一次即可恢复；
 *   **确定性缺陷会在第二次同样失败**（不会因此被掩盖），且失败信息带诊断上下文。
 */
async function waitForHydration(page: Page) {
  const wait = () =>
    page.waitForFunction(
      () => document.documentElement.dataset.hydrated === "true",
      undefined,
      { timeout: HYDRATION_TIMEOUT_MS },
    );

  try {
    await wait();
    return;
  } catch {
    // 首次超时 → 重新整页加载一次（保留当前 URL）
  }

  const url = page.url();
  await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
  try {
    await wait();
  } catch (err) {
    // 仍失败：带上诊断信息再抛，便于下次失败时直接定位
    const diag = await page
      .evaluate(() => ({
        url: location.href,
        title: document.title,
        htmlClasses: document.documentElement.className,
        scripts: document.querySelectorAll('script[src*="/_next/"]').length,
        bodyChildren: document.body?.childElementCount ?? null,
        nextErrorOverlay: !!document.querySelector("nextjs-portal, #nextjs__container_errors"),
        visibleText: (document.body?.innerText || "").replace(/\s+/g, " ").slice(0, 160),
      }))
      .catch(() => null);
    throw new Error(
      `等待 hydration 超时（已整页重载重试一次仍失败）\n  重试前 URL: ${url}\n  诊断: ${JSON.stringify(diag)}\n  原始错误: ${String(err)}`,
    );
  }
}

/**
 * standalone 运行时的数据目录。
 * `pnpm start` 以 `.next/standalone` 为 cwd（见 scripts/start-standalone.mjs），
 * 故运行时 data/ 落在其下（与仓库根的 data/ 不是同一个）。
 * ⚠ 勿写死绝对路径——CI 的工作目录不是本机路径（曾因写死 `/home/ysy/...`
 *   而在 CI 必红，只是当时这些用例被 TOTP_SECRET 跳过而没暴露）。
 */
const STANDALONE_DATA_DIR = join(process.cwd(), ".next", "standalone", "data");

/**
 * 读取 Radicale 存储里某个事件资源的**原始 ICS 文本**（按内容里的 UID 匹配）。
 *
 * 为什么需要它：`\,` 这类 TEXT 转义在**读方向**会被本站与桌面客户端反转义，
 * 只有**不做反转义的手机端 CalDAV 客户端**（华为/鸿蒙日历）才会把
 * `LOCATION:Providence\, RI\, USA` 原样显示出来——即从 `/api/calendar` 看永远是
 * 干净的，必须看原始文本才拦得住这类回归。
 * 存储位置：compose 与 CI 都把仓库的 `radicale/` 挂到容器的 `/data`
 * （`collections/collection-root/<用户>/<集合>/<href>.ics`）。
 * ⚠ 别猜文件名：Radicale 的 href → 文件名会剥掉域名段（`uid@host` 只留 `uid`）。
 */
function readRawIcs(uidNeedle: string): string {
  const root = join(process.cwd(), "radicale", "collections", "collection-root");
  if (!existsSync(root)) {
    throw new Error(`未找到 Radicale 存储目录 ${root}（本地需启动 radicale 容器）`);
  }
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      // .Radicale.cache 里是同一份内容的缓存副本，跳过
      if (entry.name.startsWith(".")) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.name.endsWith(".ics")) {
        const text = readFileSync(full, "utf8");
        if (text.includes(uidNeedle)) return text;
      }
    }
  }
  throw new Error(`未在 ${root} 找到含 ${uidNeedle} 的 .ics`);
}

/**
 * 日历服务是否**真的**可用（真实探测，而非只看环境变量）：
 * `/api/calendar` 在「未配置 CALDAV_URL」时返回 503、「配了但连不上」返回 502，
 * 两者都渲染不出月视图。需要真实日历服务的用例据此跳过——
 * 本地未起 Radicale（`docker start <容器>`）或 CI 未起服务时不再假红。
 * ⚠ 必须在登录后调用（该接口是站主专属，游客会得到 401）。
 */
async function calendarAvailable(page: Page) {
  const r = await page.request.get(
    "/api/calendar?start=2026-01-01&end=2026-01-02",
  );
  return r.status() === 200;
}

/** 整页导航到站内页面（`[locale]` 下的页面）并等待可交互 = goto + hydration。 */
async function gotoReady(page: Page, path: string) {
  await page.goto(path, { waitUntil: "domcontentloaded" });
  await waitForHydration(page);
}

/**
 * 写信页「选发件人」（2026-10-17 起裸「写邮件」**不再预选**：入口没带账号就留空，
 * 多账号下"替你选一个"就是替你决定以谁的身份发信）。用法：`await pickSender(page, "me@mail.example.cn")`。
 * ⚠ 标签用的是发件人姓名/邮箱（`senderLabel`），不是备注名。
 */
async function pickSender(page: Page, label: string) {
  await page.locator("#mail-from").click();
  await page.getByRole("option", { name: label }).click();
  await expect(page.locator("#mail-from")).toContainText(label);
}

/**
 * 正文是 CodeMirror 的 contenteditable（2026-10-29）：没有 `value`，用 innerText。
 * `fill()` 对 contenteditable 仍然可用（CodeMirror 会收到 input 事件）。
 */
async function expectBodyText(page: Page, expected: string | RegExp) {
  const body = page.locator("#mail-body");
  if (expected instanceof RegExp) {
    await expect.poll(() => body.getAttribute("data-value")).toMatch(expected);
  } else {
    await expect.poll(() => body.getAttribute("data-value")).toBe(expected);
  }
}

/**
 * 点页面右下角的按钮之前，先等 toast 散干净。
 *
 * toast 叠在右下角（`fixed bottom-4 right-4`），会盖住它正下方的按钮；更要命的是
 * Base UI 的 viewport 在 `mouseenter` 时 `pauseTimers()`——Playwright 的点击被拦时会
 * 反复把指针移到目标上，于是 toast 永远不消失、点击永远被拦，直接死锁到用例超时
 * （2026-12-11 CI：`通讯录：…自动收录一键存入…` 卡在点「存入通讯录」30s）。
 * 先把指针挪到左上角（离开 viewport → 计时恢复），再等它们自然消失（默认 5s）。
 */
async function waitForToastsToClear(page: Page) {
  await page.mouse.move(4, 4);
  await expect(page.locator('[data-slot="toast"]')).toHaveCount(0, { timeout: 15_000 });
}

async function expectPageOk(page: Page, path: string, heading?: string) {
  const res = await page.goto(path, { waitUntil: "domcontentloaded" });
  expect(res?.status(), `${path} 应返回 200`).toBe(200);
  if (heading) {
    await expect(
      page.getByRole("heading", { name: heading, level: 1 }),
      `${path} 应渲染 h1: ${heading}`,
    ).toBeVisible();
  }
  // 「可达」= 服务端 200 + 客户端已 hydration（其后往往紧跟交互断言）
  await waitForHydration(page);
}

/**
 * 量当前页面「顶栏容器 / 页脚容器 / 页面容器」的宽度与左缘。
 * 三者必须同宽同左缘——页面容器是站点唯一标准列（`max-w-6xl`），
 * 宽出或窄出都会让跳转时的标题（视觉锚点）左右横移。
 */
async function measureColumns(page: Page) {
  return page.evaluate(() => {
    const box = (el: Element | null) => {
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return { x: Math.round(b.x), w: Math.round(b.width) };
    };
    return {
      header: box(document.querySelector(".site-header > div")),
      footer: box(document.querySelector("footer > div")),
      container: box(document.querySelector("main > div")),
    };
  });
}

/** 收集页面 console 错误 / 未捕获异常 */
function collectPageErrors(page: Page) {
  const errors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
  });
  page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`));
  return errors;
}

// 测试密钥：优先取环境变量（CI 注入），否则读本地 .env
// CI 未注入时跳过——登录/主人功能由本地 E2E 与人工验证覆盖
const totpSecret = (() => {
  if (process.env.TOTP_SECRET) return process.env.TOTP_SECRET;
  try {
    const env = readFileSync(join(process.cwd(), ".env"), "utf8");
    return env.match(/^TOTP_SECRET=(.+)$/m)?.[1]?.trim() ?? null;
  } catch {
    return null;
  }
})();

/** 日历 API 的本地/CI 测试配置：CI 用环境变量，本地回退读 .env */
function caldavTestConfig(): { url: string; user: string; password: string } | null {
  const env = (key: string): string | null => {
    if (process.env[key]) return process.env[key] ?? null;
    try {
      const text = readFileSync(join(process.cwd(), ".env"), "utf8");
      return text.match(new RegExp(`^${key}=(.+)$`, "m"))?.[1]?.trim() ?? null;
    } catch {
      return null;
    }
  };
  const url = env("CALDAV_URL");
  const user = env("CALDAV_USER");
  const password = env("CALDAV_PASSWORD");
  if (!url || !user || !password) return null;
  return { url: url.replace(/\/$/, ""), user, password };
}

/** 用 TOTP 码登录，成功后落在首页 */
async function loginWithCode(page: Page, code: string) {
  await gotoReady(page, "/login");
  await page.locator("#auth-code").fill(code);
  await expect(page).toHaveURL(/\/$/);
}

test.describe("页面可达性", () => {
  test("首页：200 + 中文内容", async ({ page }) => {
    await expectPageOk(page, "/", "YU Shaoyuan");
    await expect(page.getByText("你好，我是")).toBeVisible();
  });

  test("英文首页：200", async ({ page }) => {
    await expectPageOk(page, "/en", "YU Shaoyuan");
  });

  test("核心子页面：200", async ({ page }) => {
    for (const path of ["/publications", "/talks", "/projects", "/blog", "/ccf", "/cas", "/nav", "/deadlines", "/venues"]) {
      await expectPageOk(page, path);
    }
  });

  test("博客文章页：200 + 渲染标题", async ({ page }) => {
    await expectPageOk(page, "/blog/welcome", "欢迎来到我的博客");
  });

  test("博客文章页：TOC 锚点 + 阅读时间", async ({ page }) => {
    await expectPageOk(page, "/blog/welcome");
    // 目录侧栏存在且含文章标题锚点
    const tocLink = page.locator('nav[aria-label="目录"] a[href="#欢迎"]');
    await expect(tocLink).toBeVisible();
    // 阅读时间显示
    await expect(page.getByText(/阅读 \d+ 分钟|min read/)).toBeVisible();
    // 点击目录锚点后 URL 带 hash（中文会被 URL 编码，先解码再断言）
    await tocLink.click();
    await expect
      .poll(() => decodeURIComponent(page.url()))
      .toContain("#欢迎");
  });

  test("博客多语言：/blog 与 /en/blog 列出同一批文章", async ({ page }) => {
    const notice = page.locator('[data-slot="blog-fallback-notice"]');

    // ⚠ 先测无前缀（中文）路径，再测 /en 路径：访问过 /en/* 后 next-intl 会写入
    // NEXT_LOCALE=en cookie，之后同一 context 内的无前缀路径会被重定向到 /en。
    await page.context().clearCookies();

    // 仅英文版的文章在中文列表下同样可见（回退显示英文原文）
    await expectPageOk(page, "/blog");
    await expect(page.getByText("Notes on Interpreting LLMs")).toBeVisible();
    await expectPageOk(
      page,
      "/blog/llm-interpretability-notes",
      "Notes on Interpreting LLMs",
    );
    await expect(notice).toBeVisible();
    await expect(notice).toContainText("本文暂无中文版本");

    // 反向：仅中文版的文章在英文列表下同样可见，详情页回退显示中文原文
    await expectPageOk(page, "/en/blog");
    await expect(page.getByText("欢迎来到我的博客")).toBeVisible();
    await expectPageOk(page, "/en/blog/welcome", "欢迎来到我的博客");
    await expect(notice).toBeVisible();
    await expect(notice).toContainText(/isn't available in English/);

    // 文章在两种语言下成对存在（语言切换不会 404）；双语文章各显示对应版本、
    // 不显示回退提示的行为由构建期「全部文章 × 全部语言」路由 + 手动验证覆盖
    // （见 AGENTS.md 博客一节）。
  });
});

test.describe("旧链接与 SEO 资源", () => {
  test("/zh 及 /zh/* 301 重定向到无前缀路径", async ({ request }) => {
    for (const [from, to] of [
      ["/zh", "/"],
      ["/zh/publications", "/publications"],
      ["/zh/blog/welcome", "/blog/welcome"],
    ] as const) {
      const res = await request.get(from, { maxRedirects: 0 });
      expect(res.status(), `${from} 应为 301`).toBe(301);
      expect(res.headers()["location"], `${from} 的 Location`).toBe(to);
    }
  });

  test("RSS feed 可用且为 XML", async ({ request }) => {
    const res = await request.get("/feed.xml");
    expect(res.status()).toBe(200);
    expect(res.headers()["content-type"]).toContain("application/rss+xml");
    expect(await res.text()).toContain("<rss version=\"2.0\"");
  });

  test("sitemap 不含 /zh 前缀 URL", async ({ request }) => {
    const res = await request.get("/sitemap.xml");
    expect(res.status()).toBe(200);
    expect(await res.text()).not.toContain("/zh");
  });

  test("文章 OG 图：200 + PNG", async ({ request }) => {
    const res = await request.get("/blog/welcome/opengraph-image");
    expect(res.status()).toBe(200);
    expect(res.headers()["content-type"]).toContain("image/png");
  });

  test("站点 OG 图：200 + PNG", async ({ request }) => {
    const res = await request.get("/opengraph-image");
    expect(res.status()).toBe(200);
    expect(res.headers()["content-type"]).toContain("image/png");
  });
});

/**
 * 字体策略（见 AGENTS.md「字体策略」与 app/globals.css）：
 * **按「角色」分派，与页面语言无关** —— 同一元素在中/英页面必然同族。
 * 对齐 Anthropic 官网范式（实测：其 `body`/`main` 默认即衬线，无衬线是覆盖层）：
 * - 无衬线（默认，约 90% 文本）：全部页面标题（h1）、功能 UI、说明文字、
 *   元数据（日期/计数）、**外部专名（会议/期刊全名、外链名）**
 * - 有衬线：**两个角色** —— ① 连续阅读的长正文（≥16px + 行高 ≥1.6，载体带
 *   `data-longform`）；② **首页 hero 的展示标题块**（人名 + 职务行，载体带
 *   `data-display-serif`，对应 Anthropic 首页 `.big-cta_title` 的 68px 衬线）
 * - 等宽：标识符与数字（缩写/ISSN/年份/日期）、逐字代码、品牌 Logo，
 *   以及 `.eyebrow-label` 全大写技术眉标
 *
 * ⚠ 判据是「衬线**单义**」：长正文的衬线 = 「你在读一段正文」，展示标题块的
 *   衬线 = 「这是身份/品牌签名」。两者都不得降级去承担小字说明——一旦衬线
 *   同时是大标题又是小字说明，sans/serif 的对比就不再指向任何语义。
 *
 * 旧范式（按页面语言切字体 / 衬线覆盖说明文字与专名）已废弃。
 */
test.describe("字体策略（按角色）", () => {
  /** 读取元素解析后的 font-family 声明值 */
  async function family(page: Page, selector: string) {
    return page
      .locator(selector)
      .first()
      .evaluate((el) => getComputedStyle(el).fontFamily);
  }

  const SERIF = /Tinos/i; // 有衬线栈首族——**仅长正文（data-longform）合法**
  const MONO = /Noto Sans Mono CJK SC/i; // 等宽栈首族（自托管分片）

  /**
   * 一次导航内抓取多个选择器的解析字体族（元素不存在 → null，**不等待**）。
   *
   * ⚠ 不要用 `locator.evaluate` 做这件事：元素缺失时它会一直等到**用例超时**
   *   （30s）才抛错，在跨海 CI 上会把「选择器写错」伪装成「用例超时」。
   */
  async function families(page: Page, selectors: readonly string[]) {
    return page.evaluate((sels) => {
      const out: Record<string, string | null> = {};
      for (const s of sels) {
        const el = document.querySelector(s);
        out[s] = el ? getComputedStyle(el).fontFamily : null;
      }
      return out;
    }, selectors as string[]);
  }

  /**
   * 核心不变式：同一元素在中文页与英文页必须解析到同一个字体族。
   *
   * ⚠ 成本：跨 3 对页面。若「每个选择器各走一轮」（原始的 3 × 5 写法），仅 5 个
   *   选择器就要 **30 次整页导航** —— 本地够快、CD 上必碰 30s 超时。
   *   故改为**每对页面各导航一次、一次抓完全部选择器**（6 次导航）。
   */
  test("同一元素跨中/英页面同族（核心不变式）", async ({ page }) => {
    test.slow();
    const pairs: [string, string][] = [
      ["/", "/en"],
      ["/ccf", "/en/ccf"],
      ["/venues", "/en/venues"],
    ];
    const selectors = [
      "h1",
      "main p",
      ".site-header a[data-slot='button']",
      "footer p",
      ".font-mono",
    ] as const;

    for (const [zh, en] of pairs) {
      // ⚠ 先中文再英文：访问 /en/* 会写 NEXT_LOCALE=en cookie，
      // 其后的无前缀路径会被重定向到 /en，导致「中文页」其实测的是英文页。
      await page.context().clearCookies();
      await page.goto(zh, { waitUntil: "domcontentloaded" });
      const zhFonts = await families(page, selectors);
      await page.goto(en, { waitUntil: "domcontentloaded" });
      const enFonts = await families(page, selectors);

      let compared = 0;
      for (const sel of selectors) {
        const zhFont = zhFonts[sel];
        const enFont = enFonts[sel];
        if (zhFont === null || enFont === null) continue;
        compared++;
        expect(enFont, `${sel} 在 ${zh} 与 ${en} 应同族`).toBe(zhFont);
      }
      // 防假绿：选择器全部失效（类名改动、元素被移除）时上面会全部 continue 掉，
      // 用例「通过」却什么都没测。故要求每对页面至少比较到一个元素。
      expect(compared, `${zh} 与 ${en} 未比较到任何元素，选择器可能已失效`).toBeGreaterThan(0);
    }
  });

  test("功能性 UI 一律无衬线（顶部栏/页脚/区块标题/徽章/分段控件）", async ({ page }) => {
    const probes: [string, string][] = [
      ["/ccf", ".site-header a[data-slot='button']"],
      ["/ccf", "footer p"],
      ["/ccf", "h2"],
      ["/ccf", "[data-slot='badge']"],
      ["/ccf", "[data-slot='toggle-group-item']"],
      ["/venues", "[data-slot='badge']"],
    ];
    for (const [path, sel] of probes) {
      await page.goto(path, { waitUntil: "domcontentloaded" });
      const loc = page.locator(sel).first();
      await expect(loc, `${path} 应存在 ${sel}`).toBeVisible();
      const f = await loc.evaluate((el) => getComputedStyle(el).fontFamily);
      expect(f, `${path} 的 ${sel} 属功能 UI，应为无衬线，实际: ${f}`).not.toMatch(SERIF);
    }
  });

  /**
   * ★ 核心不变式：衬线只有三个合法角色，且都有显式标记：
   *   a. `[data-longform]` —— 长正文（博客/速记正文）
   *   b. `[data-display-serif]` —— 首页 hero 的人名/职务展示标题块
   *   c. `[data-proper-name]` —— 学术专名（会议/期刊全名，四页数据行）
   * 其余任何地方解析到衬线栈都是违规。
   * 这条断言把「衬线语义单义」变成机器可校验的约束，防止后续新增页面时回退。
   * ⚠ 曾漏掉 c（2026-10-29 引入学术专名衬线时没同步本用例），导致四个数据页
   *   长期红着——新增衬线角色时**必须**同时新增标记 + 在这里放行。
   */
  test("衬线只出现在三个已标记的角色内", async ({ page }) => {
    test.slow(); // 16 条路由整页导航，见文件顶部「超时预算」
    for (const path of [
      "/",
      "/publications",
      "/talks",
      "/projects",
      "/blog",
      "/blog/welcome",
      "/blog/llm-interpretability-notes",
      "/nav",
      "/ccf",
      "/cas",
      "/deadlines",
      "/venues",
      "/login",
      "/en",
      "/en/venues",
      "/en/ccf",
    ]) {
      await page.goto(path, { waitUntil: "domcontentloaded" });
      const offenders = await page.locator("main *").evaluateAll((els) =>
        els
          .filter((el) => {
            const s = getComputedStyle(el);
            if (!s.fontFamily.includes("Tinos")) return false;
            return (
              !el.closest("[data-longform]") &&
              !el.closest("[data-display-serif]") &&
              !el.closest("[data-proper-name]")
            );
          })
          .map((el) => `${el.tagName.toLowerCase()}.${String(el.className).slice(0, 48)}`)
          .slice(0, 6),
      );
      expect(offenders, `${path} 在三个衬线角色之外使用了衬线`).toEqual([]);
    }
  });

  /**
   * h1 默认无衬线（Anthropic 范式：衬线不承担页面标题）。
   * 唯一例外：首页 hero 的人名 —— 它是「展示标题块」（data-display-serif），
   * 对应 Anthropic 首页 `.big-cta_title` 的大字衬线写法。
   */
  test("h1 无衬线（首页人名除外）", async ({ page }) => {
    test.slow(); // 14 条路由整页导航，见文件顶部「超时预算」
    for (const path of [
      "/publications",
      "/talks",
      "/projects",
      "/blog",
      "/blog/welcome",
      "/nav",
      "/ccf",
      "/cas",
      "/deadlines",
      "/venues",
      "/login",
      "/en/venues",
    ]) {
      await page.goto(path, { waitUntil: "domcontentloaded" });
      const f = await family(page, "h1");
      expect(f, `${path} 的页面主标题应为无衬线，实际: ${f}`).not.toMatch(SERIF);
    }

    // 首页 hero：人名是唯一合法的「衬线 h1」，且必须带 data-display-serif 标记
    for (const path of ["/", "/en"]) {
      await page.goto(path, { waitUntil: "domcontentloaded" });
      const marked = await page
        .locator("main h1")
        .first()
        .evaluate((el) => !!el.closest("[data-display-serif]"));
      expect(marked, `${path} 的衬线 h1 必须位于 [data-display-serif] 内`).toBe(true);
    }
  });

  test("等宽：Logo / 标识符 / 逐字代码统一走 Noto Sans Mono CJK SC", async ({ page }) => {
    await page.goto("/blog/welcome", { waitUntil: "domcontentloaded" });
    expect(await family(page, ".prose code"), "代码块应等宽").toMatch(MONO);
    expect(await family(page, ".site-header a.font-mono"), "Logo 应等宽").toMatch(MONO);

    await page.goto("/ccf", { waitUntil: "domcontentloaded" });
    expect(await family(page, "li span.font-mono"), "CCF 缩写应等宽").toMatch(MONO);
  });

  /**
   * 字阶下限：全站最小字号 12px（不再出现 10/11px 的「看不清」小字）。
   * 字阶为 12/14/16/18/20/24/30/48（长正文 17px 除外）。
   * ⚠ 排除 REUI 日历（安装产物，内部 11px 事件 chip 属第三方样式）。
   */
  test("正文文本不小于 12px", async ({ page }) => {
    for (const path of ["/", "/ccf", "/cas", "/venues", "/deadlines", "/nav", "/blog"]) {
      await page.goto(path, { waitUntil: "domcontentloaded" });
      const offenders = await page.locator("main *").evaluateAll((els) =>
        els
          .filter((el) => {
            if (el.closest("[data-slot^='event-calendar']")) return false;
            const own = [...el.childNodes]
              .filter((n) => n.nodeType === 3)
              .map((n) => (n.textContent ?? "").trim())
              .join("")
              .trim();
            if (!own) return false;
            const s = getComputedStyle(el);
            if (s.visibility === "hidden" || s.display === "none") return false;
            return parseFloat(s.fontSize) < 12;
          })
          .map((el) => `${el.tagName.toLowerCase()}.${String(el.className).slice(0, 40)} @${getComputedStyle(el).fontSize}`)
          .slice(0, 6),
      );
      expect(offenders, `${path} 存在小于 12px 的正文文本`).toEqual([]);
    }
  });

  /**
   * 等宽眉标（`.eyebrow-label`）：全大写 + 等宽，用于数据卡片的短标签。
   * 这是 Anthropic 范式的第三种语气（技术性标注），必须落在等宽族。
   *
   * ⚠ **这是「样式令牌」的契约测试，不是元素存在性测试**：2026-10-28 用
   *   `ScholarStats` 替掉四页的大统计卡之后，页面上已经没有 `.eyebrow-label`
   *   的实际使用者，原版用例（`/ccf` 上找 `.eyebrow-label` 并断言可见）因此
   *   **长期红着**——测的是「某个历史元素还在不在」，而不是「这个令牌是否仍然
   *   符合设计」。改为临时插入一个探针元素量计算样式：令牌若被改坏（退回
   *   无衬线、丢掉 uppercase），这里立刻红；将来真有地方用它时也不必改测试。
   */
  test("等宽眉标令牌 = 等宽 + 全大写", async ({ page }) => {
    await page.goto("/ccf", { waitUntil: "domcontentloaded" });
    const probe = await page.evaluate(() => {
      const el = document.createElement("span");
      el.className = "eyebrow-label";
      el.textContent = "PROBE";
      document.body.appendChild(el);
      const s = getComputedStyle(el);
      const out = { family: s.fontFamily, transform: s.textTransform };
      el.remove();
      return out;
    });
    expect(probe.family, "`.eyebrow-label` 应走等宽族").toMatch(MONO);
    expect(probe.transform, "`.eyebrow-label` 应全大写").toBe("uppercase");
  });

  /**
   * 客户端切换语言（不刷新）时字体**不应变化**——角色制下字体与语言无关。
   * 用客户端点击而非直接 goto（直接 goto 走完整 SSR，绕过客户端渲染路径）。
   */
  test("客户端切换语言：字体不变", async ({ page }) => {
    await page.context().clearCookies();
    await gotoReady(page, "/venues");
    const body = page.locator("main p").first();
    const font = () => body.evaluate((el) => getComputedStyle(el).fontFamily);
    const before = await font();

    await page.getByRole("button", { name: "Switch language" }).click();
    await page.getByRole("menuitem", { name: /English/i }).first().click();
    await expect(page).toHaveURL(/\/en\/venues$/);

    // URL 先于 RSC 提交落地，故 poll 等字体稳定
    await expect
      .poll(font, { message: "切换语言后字体不应变化（角色制与语言无关）" })
      .toBe(before);
  });

  test("未匹配路由渲染站内 404（无衬线主标题 + 语言化文案 + 返回入口）", async ({ page }) => {
    const res = await page.goto("/no-such-page");
    expect(res?.status()).toBe(404);

    // 2026-09 前项目缺根级 not-found.tsx，未匹配 URL 会落到 Next 内置 404
    // （h1 class=next-error-h1、字体 system-ui、英文硬编码），现改为站内 404
    const h1 = page.locator("h1");
    await expect(h1).toBeVisible();
    const f = await family(page, "h1");
    expect(f, "404 主标题应为无衬线栈").not.toMatch(SERIF);
    await expect(page.getByText("页面不存在")).toBeVisible();
    await expect(page.getByRole("link", { name: "首页" })).toBeVisible();

    // 英文语境下渲染英文文案、返回链接带 /en 前缀（字体与中文页一致）
    const enRes = await page.goto("/en/no-such-page");
    expect(enRes?.status()).toBe(404);
    await expect(page.getByText("Page not found")).toBeVisible();
    await expect(page.getByRole("link", { name: "Home" })).toHaveAttribute("href", "/en");
    expect(await family(page, "h1")).not.toMatch(SERIF);
  });
});

/**
 * 排版与可访问性规格（WCAG AA 对比度 / 卡片内边距 / 字阶）
 *
 * 本项目没有视觉回归基线，故把「程序化取证」的结论固化成断言。
 *
 * ⚠ 颜色换算必须交给浏览器自己：Tailwind v4 下 `getComputedStyle` 返回的是
 *   `lab(...)` / `oklab(...)`（不是 rgb），**手写换算极易算错并给出「全部通过」的假结果**
 *   （项目曾据此误判浅色徽章达标，实际只有 4.35:1）。这里用 canvas 作精确转换器：
 *   连续两次赋值 `fillStyle`（先非法哨兵、再目标值），随后 `getImageData` 得到
 *   浏览器自己的非预乘 sRGB。暗色主题必须真测——半透明底只有合成后才知道实际对比度。
 */
test.describe("排版与可访问性规格", () => {
  /** WCAG 相对亮度 */
  const relLum = (c: number[]) => {
    const f = (v: number) => {
      v /= 255;
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
  };
  const ratio = (a: number[], b: number[]) => {
    const [x, y] = [relLum(a), relLum(b)];
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  };
  const flatten = (fg: number[], bg: number[]) => {
    const a = fg[3] ?? 1;
    return [0, 1, 2].map((i) => fg[i] * a + bg[i] * (1 - a));
  };

  /** 收集 main 内所有「有自有文本节点」的元素的颜色 / 祖先背景链 / 字号字重 */
  async function collectText(page: Page) {
    return page.evaluate(() => {
      type Item = {
        txt: string;
        color: string;
        chain: string[];
        fs: number;
        fw: number;
        cls: string;
      };
      const out: Item[] = [];
      const walk = (el: Element) => {
        const cs = getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0")
          return;
        const own = [...el.childNodes]
          .filter((n) => n.nodeType === 3)
          .map((n) => (n.textContent ?? "").trim())
          .join("")
          .trim();
        if (own && el.getBoundingClientRect().width > 0) {
          const chain: string[] = [];
          let cur: Element | null = el;
          while (cur) {
            chain.push(getComputedStyle(cur).backgroundColor);
            cur = cur.parentElement;
          }
          out.push({
            txt: own.slice(0, 24),
            color: cs.color,
            chain,
            fs: parseFloat(cs.fontSize),
            fw: parseFloat(cs.fontWeight),
            cls: String(el.className).slice(0, 48),
          });
        }
        for (const c of el.children) walk(c);
      };
      const root = document.querySelector("main");
      if (root) walk(root);
      return out;
    });
  }

  /** 用 canvas 把任意 CSS 颜色（lab / oklab / 带 alpha）换成精确 sRGB */
  async function toSrgb(page: Page, colors: string[]) {
    return page.evaluate((list: string[]) => {
      const cv = document.createElement("canvas");
      cv.width = cv.height = 1;
      const cx = cv.getContext("2d")!;
      return list.map((v) => {
        cx.fillStyle = "#123456"; // 哨兵：v 非法时保持不变，可据此判断
        cx.fillStyle = v;
        cx.clearRect(0, 0, 1, 1);
        cx.fillRect(0, 0, 1, 1);
        const d = cx.getImageData(0, 0, 1, 1).data;
        return [d[0], d[1], d[2], d[3] / 255] as number[];
      });
    }, colors);
  }

  /** 返回该页面所有未达 WCAG AA 的文本（正文 4.5:1 / 大字 3:1） */
  async function contrastFailures(page: Page, path: string, dark?: boolean) {
    await page.goto(path, { waitUntil: "domcontentloaded" });
    if (dark !== undefined)
      await page.waitForFunction(
        (d) => document.documentElement.classList.contains("dark") === d,
        dark,
      );
    const items = await collectText(page);
    const all = [...new Set(items.flatMap((i) => [i.color, ...i.chain]))];
    const conv = await toSrgb(page, all);
    const byColor = new Map(all.map((v, i) => [v, conv[i]]));
    const bad: string[] = [];
    for (const it of items) {
      const fg = byColor.get(it.color);
      if (!fg) continue;
      let bg: number[] | null = null;
      for (const c of it.chain) {
        const p = byColor.get(c);
        if (p && p[3] > 0.99) {
          bg = p;
          break;
        }
      }
      if (!bg) bg = [255, 255, 255, 1];
      const r = ratio(fg[3] < 1 ? flatten(fg, bg) : fg, bg);
      const large = it.fs >= 24 || (it.fs >= 18.66 && it.fw >= 700);
      const need = large ? 3 : 4.5;
      if (r < need)
        bad.push(`"${it.txt}" ${r.toFixed(2)}:1（需 ${need}）fg=${it.color} ${it.cls}`);
    }
    return bad;
  }

  const AA_ROUTES = [
    "/",
    "/blog/welcome",
    "/ccf",
    "/cas",
    "/deadlines",
    "/venues",
    "/nav",
    "/login",
  ];

  test("正文文本对比度达 WCAG AA（浅色 + 深色）", async ({ page }) => {
    test.slow(); // 8 条路由 × 2 主题 = 16 次导航，见文件顶部「超时预算」
    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      for (const path of AA_ROUTES) {
        const bad = await contrastFailures(page, path, scheme === "dark");
        expect(bad, `${scheme} 主题下 ${path} 存在未达 WCAG AA 的文本`).toEqual([]);
      }
    }
  });

  /**
   * 卡片内边距四边必须对称。
   *
   * ⚠ 陷阱：`ui/card.tsx` 的 `Card` 自带 `py-(--card-spacing)`（16px），而 `CardContent`
   *   基础类只有 `px-*`。故在 `CardContent` 上写 `p-3` / `py-4` / `pb-3` **只改水平方向**，
   *   垂直方向会变成 `16 + N`（曾出现 28:12、32:16 的「上下发空」）。
   *   正确写法是同时给 `Card` 加 `py-0`，让 CardContent 独自掌控内边距。
   */
  test("卡片内边距四边对称", async ({ page }) => {
    for (const path of ["/", "/blog", "/nav", "/ccf", "/cas", "/deadlines", "/venues", "/publications"]) {
      await page.goto(path, { waitUntil: "domcontentloaded" });
      const bad = await page.evaluate(() => {
        const out: string[] = [];
        for (const card of document.querySelectorAll("[data-slot=card]")) {
          const cr = card.getBoundingClientRect();
          const provs = [...card.children].filter((c) =>
            /card-(header|content|footer)/.test(c.getAttribute("data-slot") ?? ""),
          );
          if (!provs.length) continue;
          let t = Infinity;
          let b = -Infinity;
          let l = Infinity;
          let r = -Infinity;
          let measurable = false;
          for (const pv of provs) {
            const pcs = getComputedStyle(pv);
            const pb = pv.getBoundingClientRect();
            if (pb.width <= 0) continue;
            measurable = true;
            t = Math.min(t, pb.top + parseFloat(pcs.paddingTop));
            b = Math.max(b, pb.bottom - parseFloat(pcs.paddingBottom));
            l = Math.min(l, pb.left + parseFloat(pcs.paddingLeft));
            r = Math.max(r, pb.right - parseFloat(pcs.paddingRight));
          }
          if (!measurable || !isFinite(t)) continue;
          // 排除被 grid 拉伸到等高的卡片：内容顶对齐 → 底部留白属布局而非内边距
          const ccs = getComputedStyle(card);
          const gap = parseFloat(ccs.rowGap) || 0;
          const inner = provs.reduce((s, x) => s + x.getBoundingClientRect().height, 0);
          const natural =
            parseFloat(ccs.paddingTop) +
            parseFloat(ccs.paddingBottom) +
            inner +
            gap * Math.max(0, provs.length - 1);
          if (cr.height > natural + 2) continue;

          const vals = {
            t: Math.round(t - cr.top),
            b: Math.round(cr.bottom - b),
            l: Math.round(l - cr.left),
            r: Math.round(cr.right - r),
          };
          if (Math.abs(vals.t - vals.b) > 2 || Math.abs(vals.t - vals.l) > 2)
            out.push(`上${vals.t} 下${vals.b} 左${vals.l} 右${vals.r} ${String(card.className).slice(0, 40)}`);
        }
        return out.slice(0, 6);
      });
      expect(bad, `${path} 存在内边距不对称的卡片（Card 与 CardContent 内边距叠加？）`).toEqual([]);
    }
  });

  /**
   * 字阶：只允许体系内的值。30/36 用于页面主标题，48/60 用于首页展示标题块。
   * 防的是 `text-[0.8rem]`（12.8px）这类非体系、非整数的「看起来差不多」尺寸。
   */
  test("字阶只用体系内的值", async ({ page }) => {
    const ALLOWED = [12, 14, 16, 17, 18, 20, 24, 30, 36, 48, 60];
    for (const path of ["/", "/blog/welcome", "/ccf", "/cas", "/deadlines", "/venues", "/nav"]) {
      await page.goto(path, { waitUntil: "domcontentloaded" });
      const bad = await page.evaluate(
        (allowed: number[]) => {
          const out = new Set<string>();
          const walk = (el: Element) => {
            if (el.closest("[data-slot^='event-calendar']")) return; // 第三方日历内部样式
            const cs = getComputedStyle(el);
            if (cs.display === "none" || cs.visibility === "hidden") return;
            const own = [...el.childNodes]
              .filter((n) => n.nodeType === 3)
              .map((n) => (n.textContent ?? "").trim())
              .join("")
              .trim();
            if (own && el.getBoundingClientRect().width > 0) {
              const px = parseFloat(cs.fontSize);
              if (!allowed.some((a) => Math.abs(a - px) < 0.01)) out.add(cs.fontSize);
            }
            for (const c of el.children) walk(c);
          };
          const root = document.querySelector("main");
          if (root) walk(root);
          return [...out];
        },
        ALLOWED,
      );
      expect(bad, `${path} 出现体系外的字号`).toEqual([]);
    }
  });

  /**
   * 最窄视口下页面内容不得横向溢出（中英文各一遍）。
   *
   * 顶部栏另有一条断言；这里防的是**内容区**的溢出——英文字段名比中文长得多，
   * 单个 `shrink-0` 的筛选 chip 就能宽过 360px 视口（`/en/ccf` 曾溢出 64px）。
   */
  test("窄屏（360px）无横向溢出", async ({ page }) => {
    test.slow(); // 8 条路由 × 2 语言 = 16 次导航，见文件顶部「超时预算」
    const routes = ["/", "/publications", "/blog", "/ccf", "/cas", "/deadlines", "/venues", "/nav"];
    await page.setViewportSize({ width: 360, height: 900 });

    const overflowAt = async (path: string) => {
      await page.goto(path, { waitUntil: "domcontentloaded" });
      return page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
    };

    // ⚠ 先中文再英文：访问 /en/* 会写 NEXT_LOCALE=en cookie，
    // 之后无前缀路径会被重定向到 /en，导致「中文页」其实测的是英文页。
    await page.context().clearCookies();
    for (const path of routes)
      expect(await overflowAt(path), `${path} 在 360px 下横向溢出`).toBeLessThanOrEqual(0);

    await page.context().clearCookies();
    for (const path of routes) {
      const en = path === "/" ? "/en" : `/en${path}`;
      expect(await overflowAt(en), `${en} 在 360px 下横向溢出`).toBeLessThanOrEqual(0);
    }
  });

  /**
   * 页面容器 = 站点唯一标准列（`max-w-6xl`）：与顶栏 / 页脚同宽同左缘。
   *
   * 全站所有「有标题的页面」共用一个列宽——宽度不一致时，跳转会让标题（视觉锚点）
   * 左右横移，观感最差（用户 2026-10 反馈：`/mail/compose` 曾单独用 `max-w-3xl`，
   * 与 `/mail` 之间往返时宽度从 768 跳到 1152）。
   * `/login` 的登录卡片是组件宽度（`max-w-sm`）、页面无标题，但页面容器同样在标准列内。
   * ⚠ owner 页面（`/mail` 全系列、`/calendar`、`/ideas`）在「站内邮件」describe 的
   *   「容器宽度」用例里覆盖（需要登录态）。
   */
  test("页面容器与站点头栏同宽同左缘（全站唯一标准列）", async ({ page }) => {
    test.slow(); // 12 条路由整页导航，见文件顶部「超时预算」
    await page.setViewportSize({ width: 1280, height: 900 });
    for (const path of [
      "/",
      "/publications",
      "/blog",
      "/blog/welcome",
      "/talks",
      "/projects",
      "/nav",
      "/ccf",
      "/cas",
      "/deadlines",
      "/venues",
      "/login",
    ]) {
      await page.goto(path, { waitUntil: "domcontentloaded" });
      const m = await measureColumns(page);
      expect(m.container, `${path} 应有页面根容器`).not.toBeNull();
      expect(m.header, `${path} 应有顶栏容器`).not.toBeNull();
      expect(m.container!.w, `${path} 的页面容器必须与顶栏同宽（max-w-6xl）`).toBe(m.header!.w);
      expect(m.container!.w, `${path} 的页面容器必须与页脚同宽`).toBe(m.footer!.w);
      expect(m.container!.x, `${path} 的页面容器必须与顶栏左缘对齐`).toBe(m.header!.x);
    }
    // 复位视口，避免影响后续用例
    await page.setViewportSize({ width: 1280, height: 720 });
  });
});

test.describe("空态与可点区域（防「看不见的文案」「点不动的卡片」）", () => {
  /**
   * ⚠ 系统性缺陷回归：`<Empty title={t("…")} />` 里的文案会落成 DOM 的 `title`
   *   属性（只有鼠标悬浮提示），**页面上一个字都不显示** —— 用户搜不到结果时
   *   只看见一个空的虚线框。当时 8 处（publications / talks / projects / blog /
   *   nav / ccf / cas / deadlines）全部如此，而既有用例只断言 h1，谁也发现不了。
   *   这里统一断言「空态容器里必须有可见文字」。
   */
  test("空态容器内必须有可见文案（多个页面）", async ({ page }) => {
    test.slow(); // 9 条路由整页导航 + 其中 6 条要填搜索框，见文件顶部「超时预算」
    const cases: { path: string; search?: string }[] = [
      { path: "/publications" },
      { path: "/talks" },
      { path: "/projects" },
      { path: "/blog", search: "zzzz-not-exist" },
      { path: "/nav", search: "zzzz-not-exist" },
      { path: "/ccf", search: "zzzz-not-exist" },
      { path: "/cas", search: "zzzz-not-exist" },
      { path: "/deadlines", search: "zzzz-not-exist" },
      { path: "/venues", search: "zzzz-not-exist" },
    ];
    for (const c of cases) {
      await gotoReady(page, c.path);
      if (c.search) {
        await page.locator("main input").first().fill(c.search);
        await page.waitForTimeout(400);
      }
      const empty = page.locator('[data-slot="empty"]').first();
      await expect(empty, `${c.path} 应出现空态`).toBeVisible();
      const visible = (await empty.innerText()).replace(/\s+/g, "");
      expect(visible.length, `${c.path} 的空态文案必须可见（不能只放在 title 属性里）`).toBeGreaterThan(0);
      // 空态文字不应只存在于 title 属性
      expect(
        await empty.locator('[data-slot="empty-title"], [data-slot="empty-description"]').count(),
        `${c.path} 空态应使用 EmptyTitle / EmptyDescription 渲染文字`,
      ).toBeGreaterThan(0);
    }
  });

  test("/deadlines 会议卡片可键盘打开（整卡可点）", async ({ page }) => {
    await gotoReady(page, "/deadlines");
    const card = page.locator(".grid.grid-cols-1 [data-slot=card]").first();
    // 卡片铺有一个覆盖整卡的按钮，供键盘到达（鼠标点击走 Card 的 onClick）
    const opener = card.locator("[data-slot=deadline-card-open]");
    await expect(opener).toHaveCount(1);

    // 聚焦后卡片必须有可见的焦点指示（环画在 Card 的 focus-within 上：
    // Card 自带 overflow-hidden，覆盖层上的外扩 ring 会被裁掉）
    const ring = () => card.evaluate((el) => getComputedStyle(el).boxShadow);
    const before = await ring();
    await opener.focus();
    expect(await ring(), "卡片获得焦点后应有可见的焦点环").not.toBe(before);

    await page.keyboard.press("Enter");
    const dialog = page.locator("[data-slot=dialog-content]");
    await expect(dialog.locator("[data-slot=dialog-title]")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  });

  test("/nav 链接卡整卡可点（悬停反馈与真实可点区域一致）", async ({ page }) => {
    await gotoReady(page, "/nav");
    // 每张链接卡都被 <a>/<Link> 包裹，且卡内不再有嵌套链接
    const wrappers = page.locator("main a.group.block");
    expect(await wrappers.count()).toBeGreaterThan(10);
    expect(await page.locator("main a.group.block a[href]").count()).toBe(0);

    // 采样卡片的四边与中心：每一点都应命中该卡片的 <a> 内部
    // （此前只有标题文字可点，卡片的 hover:border 反馈是「空头支票」）
    const misses = await page.evaluate(() => {
      const anchors = [...document.querySelectorAll<HTMLAnchorElement>("main a.group.block")];
      const bad: string[] = [];
      for (const a of anchors.slice(0, 12)) {
        const r = a.getBoundingClientRect();
        if (r.width === 0) continue;
        const pts: [number, number][] = [
          [r.left + r.width / 2, r.top + 6],
          [r.left + r.width / 2, r.top + r.height / 2],
          [r.left + r.width / 2, r.bottom - 6],
          [r.left + 6, r.top + r.height / 2],
          [r.right - 6, r.top + r.height / 2],
        ];
        for (const [x, y] of pts) {
          if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) continue;
          const hit = document.elementFromPoint(x, y);
          if (!hit || !a.contains(hit)) {
            bad.push(`${a.textContent?.trim().slice(0, 12)} @${Math.round(x)},${Math.round(y)}`);
            break;
          }
        }
      }
      return bad;
    });
    expect(misses, "这些卡片的可点区域没有覆盖整卡").toEqual([]);
  });
});

test.describe("主题切换（顶部栏）", () => {
  /**
   * 触发按钮显示的是「**所选设置**」（浅色/深色/跟随系统），与下拉菜单选项一一
   * 对应，**不是**「当前生效主题」。
   *
   * 背景（曾看起来像 bug）：next-themes（`attribute="class"` + `enableSystem`）
   * 只把**解析后**的主题写进 DOM——选「跟随系统」时它先读 `prefers-color-scheme`，
   * 把结果写成 `.dark`，**「system」这个设置值在 DOM 里根本不存在**（只活在
   * `localStorage["theme"]` 与 React state）。此前触发按钮按 `.dark` 判断
   * （`dark:hidden` / `hidden dark:block`），于是「跟随系统 + 系统为浅色」时显示
   * 太阳，看似设置未生效。现由 `app/layout.tsx` 的内联 script 在首帧 paint 前
   * 标记 `<html class="theme-{light,dark,system}">`，按钮据此以 CSS 择一显示
   * 太阳 / 月亮 / 半日半夜（`data-theme-icon`，见 globals.css）。
   */
  test("按钮图标反映「所选设置」（跟随系统 ≠ 当前生效的浅/深色）", async ({ page }) => {
    const html = page.locator("html");
    const trigger = page.getByRole("button", { name: "切换主题" });
    const icon = (name: string) => trigger.locator(`[data-theme-icon="${name}"]`);
    // next-themes 写的 .dark 才是「当前生效主题」，与设置标记是两回事
    const effectiveDark = () => html.evaluate((el) => el.classList.contains("dark"));

    // 默认（新 context，无 localStorage["theme"]）= 跟随系统
    await gotoReady(page, "/");
    await expect(html).toHaveClass(/theme-system/);
    await expect(icon("system")).toBeVisible();
    await expect(icon("light")).toBeHidden();
    await expect(icon("dark")).toBeHidden();

    // ★ 关键回归：系统为深色时「跟随系统」仍显示半日半夜图标（而非月亮），
    //   与此同时生效主题确实是深色
    await page.emulateMedia({ colorScheme: "dark" });
    await expect.poll(effectiveDark).toBe(true);
    await expect(html).toHaveClass(/theme-system/);
    await expect(icon("system")).toBeVisible();
    await expect(icon("dark")).toBeHidden();

    // 手动选「深色」→ 月亮
    await trigger.click();
    await page.getByRole("menuitem", { name: "深色" }).click();
    await expect(html).toHaveClass(/theme-dark/);
    await expect(icon("dark")).toBeVisible();
    await expect(icon("system")).toBeHidden();
    await expect.poll(effectiveDark).toBe(true);

    // 手动选「浅色」→ 太阳（系统此时仍是深色，说明确实按设置而非按系统）
    await trigger.click();
    await page.getByRole("menuitem", { name: "浅色" }).click();
    await expect(html).toHaveClass(/theme-light/);
    await expect(icon("light")).toBeVisible();
    await expect(icon("system")).toBeHidden();
    await expect.poll(effectiveDark).toBe(false);

    // 回到「跟随系统」→ 半日半夜，生效主题跟随系统回到深色
    await trigger.click();
    await page.getByRole("menuitem", { name: "跟随系统" }).click();
    await expect(html).toHaveClass(/theme-system/);
    await expect(icon("system")).toBeVisible();
    await expect.poll(effectiveDark).toBe(true);
  });
});

test.describe("关键资源", () => {
  /**
   * 等宽字体的缓存头 + **中英双语可用性**（回归点）。
   *
   * 背景一（缓存）：字体最初放在 `public/fonts/`，而 Next.js 对 `public/` 下的文件
   * 默认发 `Cache-Control: public, max-age=0`——**每次访问都要发一次条件请求
   * revalidate**（304 不重传 body，但多一次网络往返）。改到 `app/fonts/` + CSS
   * 相对 url() 后由 webpack 接管：加内容哈希、输出到 `_next/static/media/`、
   * 发 immutable 长缓存。⚠ 若有人把脚本改回 `public/` 或把 url() 改回绝对路径
   * `/fonts/…`，此用例会失败。
   *
   * 背景二（不分片）：早期版本按 unicode-range 切成 latin + cjk 两个分片，
   * 于是「等宽族里有没有汉字」变成了性能开关。现已改为**单文件覆盖拉丁 +
   * 常用汉字**（Regular / Bold 各一个，那是**字重**而非覆盖分片），
   * 代码注释里的中文必须是等宽、且不能触发额外的文件下载。
   * ⚠ 若有人改回 unicode-range 分片，此用例的「恰好 2 个 URL 且均无
   * unicode-range」断言会失败。
   */
  test("等宽字体：内容哈希 + immutable 长缓存，且单文件覆盖中英、无 unicode-range", async ({
    page,
    request,
  }) => {
    await page.goto("/ccf", { waitUntil: "load" });
    await page.evaluate(() => document.fonts.ready);

    // 收集该字体族的全部 @font-face 规则（Regular + Bold → 两条）
    const faces = await page.evaluate(() => {
      const out: { url: string | undefined; unicodeRange: string }[] = [];
      for (const sheet of document.styleSheets) {
        let list: CSSRuleList;
        try {
          list = sheet.cssRules;
        } catch {
          continue; // 跨域表读不到，跳过
        }
        for (const rule of Array.from(list)) {
          if (
            rule instanceof CSSFontFaceRule &&
            rule.style.fontFamily.includes("Noto Sans Mono CJK SC")
          ) {
            const url = rule.cssText.match(/url\(["']?([^"')]+)["']?\)/)?.[1];
            // unicode-range 未设置时 cssText 里不出现该属性 → 取空串
            const ur = rule.cssText.match(/unicode-range:\s*([^;]+);/)?.[1]?.trim() ?? "";
            out.push({ url, unicodeRange: ur });
          }
        }
      }
      return out;
    });

    expect(faces.length, `应为 Regular + Bold 两条 @font-face，实际: ${faces.length}`).toBe(2);
    for (const f of faces) {
      // ⚠ 不再有 unicode-range —— 单文件覆盖中英文，不存在「汉字触发大文件下载」
      expect(f.unicodeRange, `${f.url} 不应带 unicode-range（已取消分片）`).toBe("");
      const u = f.url ?? "";
      expect(u, `字体 URL 应为构建产物路径（带内容哈希）: ${u}`).toMatch(
        /^\/_next\/static\/media\/noto-sans-mono-cjk-sc(-bold)?\.[0-9a-f]{8}\.woff2$/,
      );
      const res = await request.get(u);
      expect(res.status(), `${u} 应可访问`).toBe(200);
      const cc = res.headers()["cache-control"] ?? "";
      expect(cc, `${u} 应发 immutable 长缓存（原 public/ 方案是 max-age=0）`).toContain(
        "immutable",
      );
      expect(cc).toContain("max-age=31536000");
    }
  });

  test("等宽字体含汉字：中文按 2:1 倍宽渲染（等宽列对齐）", async ({ page }) => {
    await page.goto("/ccf", { waitUntil: "load" });
    await page.evaluate(() => document.fonts.ready);

    // 探针：拉丁 1 字 vs 汉字 1 字。Noto Sans Mono CJK SC 的度量是
    // 拉丁 0.5em / 汉字 1.0em，故一个汉字必须恰好等于两个拉丁字符宽。
    const r = await page.evaluate(() => {
      const el = document.createElement("span");
      el.style.cssText =
        "position:absolute;visibility:hidden;white-space:pre;font-family:var(--font-mono);font-size:100px";
      document.body.appendChild(el);
      const w = (t: string) => {
        el.textContent = t;
        return el.getBoundingClientRect().width;
      };
      const oneLatin = w("i");
      const oneHan = w("中");
      el.remove();
      return { oneLatin, oneHan };
    });

    expect(r.oneLatin, "拉丁字符宽应约为 0.5em = 50px").toBeCloseTo(50, 0);
    expect(r.oneHan, "汉字宽应约为 1em = 100px（等宽字体已生效，未回退系统字体）").toBeCloseTo(
      100,
      0,
    );
    expect(r.oneHan / r.oneLatin, "汉字应恰好是 2 倍拉丁宽（2:1 对齐）").toBeCloseTo(2, 1);
  });

  test("学术导航页图标（自托管 favicon）可用", async ({ page }) => {
    await expectPageOk(page, "/nav");
    // 等待所有图片加载 / fallback 完成后再检查
    await page.waitForLoadState("networkidle");
    // 至少一个自托管 favicon 应加载成功
    const broken = await page
      .locator('img[src^="/favicons/"]')
      .evaluateAll((imgs) =>
        imgs
          .map((img) => (img as HTMLImageElement).naturalWidth === 0)
          .filter(Boolean).length,
      );
    expect(broken, `导航页应有加载失败的图标（实际 ${broken} 个）`).toBe(0);
  });

  test("CCF 目录条目带 DBLP 外链", async ({ page }) => {
    await expectPageOk(page, "/ccf");
    // 绝大多数条目应有 DBLP 链接
    const dblpLinks = page.locator('a[aria-label$=" on DBLP"]');
    const count = await dblpLinks.count();
    expect(count, `DBLP 链接数应足够多（实际 ${count} 个）`).toBeGreaterThan(100);
    // 抽查：ASPLOS 行应直链到其 DBLP venue 页
    const asplosRow = page.locator("li", { hasText: "ASPLOS" }).first();
    await expect(asplosRow.locator('a[aria-label="ASPLOS on DBLP"]')).toHaveAttribute(
      "href",
      /dblp\.org\/db\/conf\/asplos/,
    );
    // 外链应新窗口打开
    await expect(asplosRow.locator('a[aria-label="ASPLOS on DBLP"]')).toHaveAttribute(
      "target",
      "_blank",
    );
  });

  test("CAS 分区表：分区徽章 + 筛选", async ({ page }) => {
    await expectPageOk(page, "/cas", "中科院 SCI 分区表");
    // 分区徽章（1-4 区）存在
    for (const zone of ["1", "2", "3", "4"]) {
      await expect
        .poll(
          async () => page.getByLabel(`${zone} 大类分区`).count(),
          `应有 ${zone} 区徽章`,
        )
        .toBeGreaterThan(0);
    }
    // 默认排序：IEEE Communications Surveys and Tutorials 大类排名第 1 应在首屏
    await expect(
      page.locator("li", { hasText: "IEEE Communications Surveys and Tutorials" }),
    ).toBeVisible();
    // 搜索过滤后列表变短（行内第二行固定含「排名 x/y」文本，用它定位行）
    const before = await page.locator("li", { hasText: "排名" }).count();
    await page.getByLabel(/搜索/).fill("pattern analysis");
    await expect(
      page.getByText("IEEE Transactions on Pattern Analysis and Machine Intelligence"),
    ).toBeVisible();
    const after = await page.locator("li", { hasText: "排名" }).count();
    expect(after).toBeGreaterThan(0);
    expect(after).toBeLessThan(before);
  });

  test("页面无控制台错误", async ({ page }) => {
    const errors = collectPageErrors(page);
    await expectPageOk(page, "/");
    expect(errors, `首页控制台错误: ${errors.join("; ")}`).toEqual([]);
  });
});

test.describe("Venue Explorer（期刊会议速查）", () => {
  test("页面 200 + 默认态热门速查区", async ({ page }) => {
    await expectPageOk(page, "/venues", "期刊会议速查");
    // 默认不铺开列表：引导 + 热门速查区（标题常驻，chips 数据驱动）
    await expect(
      page.getByRole("heading", { name: "即将截稿的 CCF-A 会议" }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: /双顶期刊/ }),
    ).toBeVisible();
  });

  test("搜索 CVPR：会议栏命中 + A 徽章 + 详情 Dialog", async ({ page }) => {
    await expectPageOk(page, "/venues");
    await page.getByLabel(/搜索/).fill("CVPR");
    await expect(page).toHaveURL(/q=CVPR/);

    const confRegion = page.getByRole("region", { name: "会议" });
    const card = confRegion
      .locator("li")
      .filter({ hasText: "IEEE/CVF Computer Vision and Pattern Recognition Conference" });
    await expect(card).toBeVisible();
    await expect(card.getByLabel("CCF A")).toBeVisible();

    // 点击卡片打开详情：全称 + 年份数据区
    await card.locator("button").click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(
      "IEEE/CVF Computer Vision and Pattern Recognition Conference",
    );
    await expect(dialog).toContainText(/20\d\d/);
  });

  test("搜索 TPAMI：期刊栏双评级徽章对照", async ({ page }) => {
    await expectPageOk(page, "/venues");
    await page.getByLabel(/搜索/).fill("TPAMI");

    const jourRegion = page.getByRole("region", { name: "期刊" });
    const card = jourRegion
      .locator("li")
      .filter({ hasText: "IEEE Transactions on Pattern Analysis and Machine Intelligence" });
    await expect(card).toBeVisible();
    // CCF-A（药丸）+ 中科院 1 区（方徽）双评级并排
    await expect(card.getByLabel("CCF A")).toBeVisible();
    await expect(card.getByLabel("中科院 1 区")).toBeVisible();

    // 清空按钮恢复默认态
    await page.getByLabel("清除搜索").click();
    await expect(
      page.getByRole("heading", { name: "即将截稿的 CCF-A 会议" }),
    ).toBeVisible();
  });
});

/**
 * 论文（手工维护）
 *
 * 数据源是 `content/publications.yaml`（纯手工维护，无任何自动同步 —— arXiv /
 * Semantic Scholar 的脚本与工作流已于 2026-09 全部移除）。当前数据为空，故这里
 * 锁住的是**工具栏契约**，它曾被踩中过：schema 允许 `thesis`，而筛选档位只有
 * 「会议/期刊/预印本」三档 → 数据合法却筛不出来（静默漂移）。
 *
 * 档位现由 `lib/publications/constants.ts` 的 `PUBLICATION_TYPES` 单一来源生成，
 * 本用例即该来源的回归：**schema 有几个类型，页面就必须有几个档位**。
 */
test.describe("论文（手工维护）", () => {
  test("类型筛选档位与 PUBLICATION_TYPES 一致，且空态有可见文案", async ({ page }) => {
    await expectPageOk(page, "/publications", "论文");

    // 「全部」+ 四种类型（conference / journal / preprint / thesis）
    const chips = page.locator('[data-slot="toggle-group-item"]');
    await expect(chips).toHaveCount(5);
    for (const label of ["全部", "会议", "期刊", "预印本", "学位论文"]) {
      await expect(
        chips.filter({ hasText: new RegExp(`^${label}$`) }),
        `筛选档位缺「${label}」`,
      ).toHaveCount(1);
    }

    // 切到「学位论文」档不应报错，空态文案仍可见（数据为空属预期）
    await chips.filter({ hasText: /^学位论文$/ }).click();
    const empty = page.locator('[data-slot="empty"]');
    await expect(empty).toContainText("暂无论文");
    await expect(empty).toContainText("论文整理中");
  });

  /**
   * 首页论文区块是**动态**的：置顶优先，无置顶则最新 N 篇，**完全没有论文时整块不渲染**
   * （不显示空状态）。提交版本的论文数据为空列表，故这里锁住的就是「不渲染」这条
   * 分支 —— 有数据的分支（置顶/最新 N 篇）需临时塞样例验证，见 AGENTS.md。
   */
  test("首页：没有论文时不渲染论文区块", async ({ page }) => {
    await gotoReady(page, "/");
    await expect(page.locator('[data-slot="home-publications"]')).toHaveCount(0);
  });
});

test.describe("主人登录（TOTP）", () => {
  test.skip(!totpSecret, "未配置 TOTP_SECRET，跳过登录测试");

  test("登录页 200 + 表单可见", async ({ page }) => {
    await expectPageOk(page, "/login");
    await expect(page.locator("#auth-code")).toBeVisible();
    // 游客提示：无需登录
    await expect(page.getByText("游客无需登录")).toBeVisible();
    // 限定在表单内：导航栏也有游客态「登录」入口
    await expect(
      page.locator("form").getByRole("button", { name: /登录|Sign in/ }),
    ).toBeVisible();
  });

  test("错误验证码被拒绝且不设会话", async ({ page }) => {
    await gotoReady(page, "/login");
    await page.locator("#auth-code").fill("000000");
    // 限定在表单内：避免命中 Next.js 路由播报器（role=alert，shadow root）
    await expect(page.locator("form").getByRole("alert")).toBeVisible();
    const cookies = await page.context().cookies();
    expect(cookies.some((c) => c.name === "owner_session")).toBe(false);
  });

  /**
   * ⚠ 登录限流（此前完全没有用例，且实际是坏的）：
   *   限流计数器曾是模块级 `new Map`，而 **Next.js 会逐请求重新求值模块**，
   *   于是每个请求都拿到空表 —— 实测连试 12 次都不锁（AGENTS.md 却写着
   *   「每 IP 5 次失败锁 15 分钟」）。修法：状态挂 `globalThis`
   *   （见 `lib/utils/global-state.ts`），并修正 IP 取值（原先取
   *   `x-forwarded-for` 首段，而 nginx 用 `$proxy_add_x_forwarded_for` 是**追加**，
   *   首段是客户端可伪造值 → 攻击者换个假头就绕过限流）。
   *
   * 用例用一个**独立的伪造 IP** 分桶，避免把跑测试的机器自己的 IP 锁 15 分钟
   * （那会让同一轮里其它登录用例全部收到 429）。
   */
  test("登录限流：同一 IP 连续 5 次失败后锁定（429 + 限流文案）", async ({ request }) => {
    // ⚠ 对生产跑冒烟时跳过：生产经 nginx，`x-real-ip` 会被**覆盖**成 runner 的真实
    //   IP（无法伪造分桶），锁定后同一轮里后续所有登录用例都会收到 429。
    //   本地跑（无 nginx）时该头原样传入，可安全分桶。
    test.skip(!!process.env.E2E_BASE_URL, "远端冒烟跳过：限流按真实 IP 分桶，会锁住 runner");
    const ip = "203.0.113.7"; // TEST-NET-3，仅用于分桶
    const post = (code: string) =>
      request.post("/api/auth/totp", {
        data: { code },
        headers: { "x-real-ip": ip },
      });

    // 前 5 次：都是「验证码无效」
    for (let i = 0; i < 5; i += 1) {
      const r = await post(String(100000 + i));
      expect(r.status(), `第 ${i + 1} 次失败应为 401`).toBe(401);
      expect((await r.json()).error).toBe("invalid_code");
    }
    // 第 6 次：锁定（修 bug 前这里是 401 —— 限流静默失效）
    const locked = await post("999999");
    expect(locked.status(), "第 6 次应返回 429（此前是静默失效的 401）").toBe(429);
    expect((await locked.json()).error).toBe("rate_limited");

    // 换一个分桶：不受影响，仍然可以正常登录（限流不误伤其它 IP）
    const code = new TOTP({ secret: totpSecret! }).generate();
    const ok = await request.post("/api/auth/totp", {
      data: { code },
      headers: { "x-real-ip": "203.0.113.99" },
    });
    expect(ok.status(), "限流不应误伤其它 IP").toBe(200);
  });

  test("正确 TOTP 码登录成功并设置会话", async ({ page }) => {
    const code = new TOTP({ secret: totpSecret! }).generate();
    await loginWithCode(page, code);
    const cookies = await page.context().cookies();
    expect(cookies.some((c) => c.name === "owner_session")).toBe(true);
  });

  test("已登录访问 /login 重定向回首页", async ({ page }) => {
    const code = new TOTP({ secret: totpSecret! }).generate();
    await loginWithCode(page, code);
    await page.goto("/login");
    await expect(page).toHaveURL(/\/$/);
  });

  test("登出后会话被清除", async ({ page }) => {
    const code = new TOTP({ secret: totpSecret! }).generate();
    await loginWithCode(page, code);
    await page.request.post("/api/auth/logout");
    const cookies = await page.context().cookies();
    expect(cookies.some((c) => c.name === "owner_session")).toBe(false);
  });

  test("我的菜单：通过导航退出登录", async ({ page }) => {
    const code = new TOTP({ secret: totpSecret! }).generate();
    await loginWithCode(page, code);

    // 桌面视口下：高频功能「速记」单列入口 +「我的」菜单
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(page.getByRole("link", { name: "速记" })).toBeVisible();
    await expect(page.getByRole("button", { name: "我的" })).toBeVisible();

    // 菜单仅含「退出登录」（权限类操作）
    await page.getByRole("button", { name: "我的" }).click();
    await expect(page.getByRole("menuitem", { name: /退出登录/ })).toBeVisible();
    await page.getByRole("menuitem", { name: /退出登录/ }).click();

    // 等导航刷新为「登录」（= 登出请求完成 + 登录态查询完成），再断言会话清除，
    // 避免登出 fetch 与 cookie 读取之间的竞态
    await expect(page.getByRole("link", { name: "登录" })).toBeVisible();
    await expect(page).toHaveURL(/\/$/);
    const cookies = await page.context().cookies();
    expect(cookies.some((c) => c.name === "owner_session")).toBe(false);
  });

  /**
   * 顶部栏响应式：断点 lg（1024）——<lg 收进汉堡 Sheet，≥lg 内联展开。
   * 回归背景：英文文案（Publications / Scratchpad / Calendar）比中文长两倍以上，
   * 登录态在 768~1023 区间内联导航放不下（实测 768px 需 910px、可用仅 705px），
   * 曾横向溢出把「我的/主题/语言」挤出视口。此处锁定「任一视口/语言/登录态下
   * 都不溢出」+「断点两侧入口均可达」。
   */
  test("响应式：多视口 × 中英文的顶部栏均不横向溢出", async ({ page }) => {
    const code = new TOTP({ secret: totpSecret! }).generate();
    await loginWithCode(page, code);

    // 768/820：中宽度（iPad 竖屏等）；1024/1280/1440：内联导航展开后
    for (const width of [768, 820, 1024, 1280, 1440]) {
      await page.setViewportSize({ width, height: 800 });
      for (const path of ["/", "/en"]) {
        await page.goto(path, { waitUntil: "domcontentloaded" });
        const { headerOverflow, docOverflow } = await page
          .locator(".site-header > div")
          .evaluate((el) => ({
            headerOverflow: el.scrollWidth - el.clientWidth,
            // scrollbar-gutter: stable 会预留滚动条宽度，故此值为 0 或负
            docOverflow:
              document.documentElement.scrollWidth -
              document.documentElement.clientWidth,
          }));
        expect(
          headerOverflow,
          `${path} @ ${width}px：顶部栏内容（登录态）不应横向溢出`,
        ).toBeLessThanOrEqual(0);
        expect(
          docOverflow,
          `${path} @ ${width}px：页面不应出现横向滚动（登录态）`,
        ).toBeLessThanOrEqual(0);
      }
    }
  });

  test("响应式：断点两侧入口都可达（<1024 汉堡菜单 / ≥1024 内联导航）", async ({ page }) => {
    const code = new TOTP({ secret: totpSecret! }).generate();
    await loginWithCode(page, code);
    const desktopNav = page.locator(".site-header nav");

    // <lg：内联导航收起，汉堡菜单出现，且 Sheet 内提供完整入口
    // （主人专属「速记/日历」也必须在此可达，否则中宽度下功能真空）
    await page.setViewportSize({ width: 768, height: 800 });
    await gotoReady(page, "/");
    await expect(desktopNav).toBeHidden();
    await page.getByRole("button", { name: "菜单" }).click();
    const sheetNav = page.locator(".sheet-nav");
    for (const name of ["首页", "博客", "速记", "日历", "导航", "邮箱"]) {
      await expect(
        sheetNav.getByRole("link", { name, exact: true }),
        `768px 汉堡菜单应含入口「${name}」`,
      ).toBeVisible();
    }
    // 移动端 Sheet 内不再渲染分隔竖线（纵向列表）
    await expect(sheetNav.locator("span.bg-border\\/60")).toBeHidden();

    // ≥lg：内联导航展开，汉堡菜单消失（不再有收起的入口）
    await page.setViewportSize({ width: 1280, height: 800 });
    await gotoReady(page, "/");
    await expect(desktopNav).toBeVisible();
    for (const name of ["首页", "博客", "速记", "日历", "导航", "邮箱"]) {
      await expect(
        desktopNav.getByRole("link", { name, exact: true }),
        `1280px 内联导航应含入口「${name}」`,
      ).toBeVisible();
    }
    await expect(page.getByRole("button", { name: "菜单" })).toBeHidden();
  });
});

test.describe("Idea 速记（主人专属）", () => {
  test.skip(!totpSecret, "未配置 TOTP_SECRET，跳过登录测试");

  test("游客访问 /ideas 被重定向到登录页", async ({ page }) => {
    await page.goto("/ideas");
    await expect(page).toHaveURL(/\/login/);
  });

  test("游客调用 ideas API 返回 401", async ({ request }) => {
    const res = await request.get("/api/ideas");
    expect(res.status()).toBe(401);
  });

  test("登录后页面 200 + 速记表单可见", async ({ page }) => {
    const code = new TOTP({ secret: totpSecret! }).generate();
    await loginWithCode(page, code);
    await expectPageOk(page, "/ideas", "Idea 速记");
    await expect(page.getByLabel(/记录一个 Idea/)).toBeVisible();
  });

  test("创建 → 标记完成 → 编辑 → 删除", async ({ page }) => {
    const code = new TOTP({ secret: totpSecret! }).generate();
    await loginWithCode(page, code);
    await gotoReady(page, "/ideas");

    const marker = String(Date.now());
    const origin = `E2E 测试 Idea ${marker}：对比学习中的灾难性遗忘`;
    const edited = `E2E 测试 Idea ${marker}（已编辑）：换个研究方向`;

    // 创建
    await page.getByLabel(/记录一个 Idea/).fill(origin);
    await page.getByRole("button", { name: "保存" }).click();
    await expect(page.getByText(origin)).toBeVisible();

    // 标记完成 → 出现「已完成」徽标（⚠ 作用域到本行：残留的其它 Idea 会让裸按钮歧义）
    const row = page.locator("li", { hasText: origin });
    await row.getByRole("button", { name: "标记为已完成" }).click();
    await expect(row).toContainText("已完成");

    // 行内编辑：改内容后保存（保存按钮在列表项内，避免与顶部表单按钮歧义）
    await page.getByRole("button", { name: "编辑" }).first().click();
    const editBox = page.locator("textarea").last();
    await editBox.fill(edited);
    await page.locator("li").getByRole("button", { name: "保存" }).click();
    await expect(page.getByText(edited)).toBeVisible();

    // 删除：站内自绘确认弹窗（**不再用原生 window.confirm**——原生弹窗不随主题、
    // 样式与站内脱节、移动端观感突兀且阻塞主线程）→ 确认后条目消失
    const nativeDialogs: string[] = [];
    page.on("dialog", (d) => void nativeDialogs.push(d.type()));
    await page.getByRole("button", { name: "删除" }).first().click();
    const confirm = page.locator('[data-slot="confirm-dialog"]');
    await expect(confirm).toBeVisible();
    await expect(confirm.locator("[data-slot=dialog-title]")).toBeVisible();
    // 取消不删除
    await confirm.getByRole("button", { name: "取消" }).click();
    await expect(confirm).toHaveCount(0);
    await expect(page.getByText(edited)).toBeVisible();
    // 再次打开并确认删除
    await page.getByRole("button", { name: "删除" }).first().click();
    await expect(confirm).toBeVisible();
    await confirm.getByRole("button", { name: "删除" }).click();
    await expect(page.getByText(edited)).toHaveCount(0);
    expect(nativeDialogs, "不应弹出原生 confirm").toEqual([]);
  });

  /**
   * 输入法（IME）组字中的 Enter = 「确认候选词」，不能触发保存（2026-11-27 用户报障：
   * 中文输入法候选词窗口里一回车，没打完的半句话就被存成一条速记）。
   *
   * 合成 keydown 覆盖两条判据，见 `lib/utils/ime.ts`：
   * - `isComposing: true`（Chrome / Edge / Firefox）；
   * - `keyCode: 229` + `isComposing: false`（Safari：compositionend 早于 keydown）。
   * 后半段反向断言「组字结束后回车仍然保存」——不能为了修这个 bug 把回车保存关掉。
   */
  test("输入法组字中的 Enter 不保存速记，组字结束后回车仍保存", async ({ page }) => {
    const code = new TOTP({ secret: totpSecret! }).generate();
    await loginWithCode(page, code);
    await gotoReady(page, "/ideas");

    const marker = `E2E IME ${Date.now()}`;
    const posts: string[] = [];
    page.on("request", (req) => {
      if (req.method() === "POST" && new URL(req.url()).pathname === "/api/ideas") {
        posts.push(req.url());
      }
    });

    let id: string | undefined;
    try {
      const box = page.getByLabel(/记录一个 Idea/);
      await box.fill("zhinengti");

      // 组字中（Chrome / Firefox）：isComposing = true
      await box.evaluate((el) => {
        el.focus();
        el.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter",
            bubbles: true,
            cancelable: true,
            isComposing: true,
          }),
        );
      });
      // 组字中（Safari 形态）：到达时 compositionend 已经发过，isComposing 为 false，
      // 只剩 keyCode 229
      await box.evaluate((el) => {
        const event = new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        });
        Object.defineProperty(event, "keyCode", { get: () => 229 });
        el.dispatchEvent(event);
      });

      await page.waitForTimeout(300);
      expect(posts, "候选词确认不应发 POST /api/ideas").toHaveLength(0);
      await expect(box, "候选词确认不应清空输入框").toHaveValue("zhinengti");

      // 组字结束后的正常回车：仍然保存（保留「回车保存」这条交互契约）
      await box.fill(marker);
      await box.press("Enter");
      await expect(page.getByText(marker)).toBeVisible();
      expect(posts, "正常回车应发一次 POST /api/ideas").toHaveLength(1);

      const data = (await (await page.request.get("/api/ideas")).json()) as {
        ideas: { id: string; content: string }[];
      };
      id = data.ideas.find((i) => i.content === marker)!.id;

      // 行内编辑框同理：组字中的 Enter 不能结束编辑（否则这次编辑被静默丢掉）
      const row = page.locator("li", { hasText: marker });
      await row.getByRole("button", { name: "编辑" }).click();
      const editBox = page.locator("textarea").last();
      await editBox.fill("zhongwen");
      await editBox.evaluate((el) => {
        el.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter",
            bubbles: true,
            cancelable: true,
            isComposing: true,
          }),
        );
      });
      // 顶部输入框 + 行内编辑框：仍在编辑态
      await expect(page.locator("textarea")).toHaveCount(2);
      await expect(editBox).toHaveValue("zhongwen");
      await page.locator("li").getByRole("button", { name: "取消" }).click();
      await expect(page.locator("textarea")).toHaveCount(1);
    } finally {
      if (id) await page.request.delete(`/api/ideas/${id}`).catch(() => {});
    }
  });

  /**
   * 失败回滚只能回滚**这一条**（2026-10-17 审计）。
   *
   * 旧实现每次操作前 `const prev = ideas` 保存整表快照，失败时 `setIdeas(prev)` ——
   * 如果请求期间另一条操作成功（B 标完成），A 的失败会把 B 的成功一起抹掉。
   * 这里让 A 的 PATCH 延迟后失败、B 正常成功，断言 B 仍为「已完成」。
   */
  test("失败回滚只影响这一条：并发的另一条成功修改不被覆盖", async ({ page }) => {
    const code = new TOTP({ secret: totpSecret! }).generate();
    await loginWithCode(page, code);
    await gotoReady(page, "/ideas");

    const marker = `E2E rollback ${Date.now()}`;
    const contentA = `${marker} A`;
    const contentB = `${marker} B`;
    let idA: string | undefined;
    let idB: string | undefined;
    try {
      for (const content of [contentA, contentB]) {
        await page.getByLabel(/记录一个 Idea/).fill(content);
        await page.getByRole("button", { name: "保存" }).click();
        await expect(page.getByText(content)).toBeVisible();
      }

      // 取两条的 id（页面不暴露 id，走 API 查）
      const data = (await (await page.request.get("/api/ideas")).json()) as {
        ideas: { id: string; content: string }[];
      };
      idA = data.ideas.find((i) => i.content === contentA)!.id;
      idB = data.ideas.find((i) => i.content === contentB)!.id;

      // 只让 A 的 PATCH 延迟后失败；B 的请求照常走真实服务端
      await page.route("**/api/ideas/*", async (route) => {
        const req = route.request();
        if (req.method() === "PATCH" && req.url().endsWith(`/${idA}`)) {
          await new Promise((r) => setTimeout(r, 600));
          await route.fulfill({
            status: 500,
            contentType: "application/json",
            body: JSON.stringify({ error: "boom" }),
          });
          return;
        }
        await route.continue();
      });

      const rowA = page.locator("li", { hasText: contentA });
      const rowB = page.locator("li", { hasText: contentB });
      await rowA.getByRole("button", { name: "标记为已完成" }).click();
      await rowB.getByRole("button", { name: "标记为已完成" }).click();

      // B 先成功落库；A 稍后失败 → 只回滚 A
      await expect(rowB).toHaveAttribute("data-idea-status", "done");
      await expect(page.getByText("保存失败，请重试")).toBeVisible();
      await expect(rowA).toHaveAttribute("data-idea-status", "open");
      await expect(rowB, "A 的失败不能把 B 的成功一起回滚").toHaveAttribute("data-idea-status", "done");
    } finally {
      // 用例失败也要自清理（否则残留的「标记为已完成」按钮会让后续用例歧义）
      for (const id of [idA, idB]) {
        if (id) await page.request.delete(`/api/ideas/${id}`).catch(() => {});
      }
    }
  });
});

test.describe("主人偏好持久化（服务器）", () => {
  test.skip(!totpSecret, "未配置 TOTP_SECRET，跳过登录测试");

  test("游客访问偏好 API 返回 401", async ({ request }) => {
    const get = await request.get("/api/preferences");
    expect(get.status()).toBe(401);
    const patch = await request.patch("/api/preferences", {
      data: { "ccf:filters": {} },
    });
    expect(patch.status()).toBe(401);
  });

  test("登录后：未知 key 与非法值被拒绝", async ({ page }) => {
    const code = new TOTP({ secret: totpSecret! }).generate();
    await loginWithCode(page, code);

    const unknown = await page.request.patch("/api/preferences", {
      data: { "unknown:key": 1 },
    });
    expect(unknown.status()).toBe(400);

    const invalid = await page.request.patch("/api/preferences", {
      data: { "ccf:filters": { level: "X" } },
    });
    expect(invalid.status()).toBe(400);
  });

  test("登录后：写入 → 读取 → 删除", async ({ page }) => {
    const code = new TOTP({ secret: totpSecret! }).generate();
    await loginWithCode(page, code);

    const payload = {
      "ccf:filters": { fields: ["人工智能"], type: "conf", level: "A", q: "" },
    };
    const r = await page.request.patch("/api/preferences", { data: payload });
    expect(r.status()).toBe(200);
    const body = (await r.json()) as { preferences: Record<string, unknown> };
    expect(body.preferences["ccf:filters"]).toEqual(payload["ccf:filters"]);

    // 读取验证
    const g = await page.request.get("/api/preferences");
    const got = (await g.json()) as { preferences: Record<string, unknown> };
    expect(got.preferences["ccf:filters"]).toEqual(payload["ccf:filters"]);

    // 删除（null）后 key 不存在
    const d = await page.request.patch("/api/preferences", {
      data: { "ccf:filters": null },
    });
    const after = (await d.json()) as { preferences: Record<string, unknown> };
    expect(after.preferences["ccf:filters"]).toBeUndefined();
  });

  test("登录后 CCF 页面从服务器恢复领域筛选", async ({ page }) => {
    const code = new TOTP({ secret: totpSecret! }).generate();
    await loginWithCode(page, code);

    // 服务器写入「人工智能 + A 级会议」偏好（模拟另一台设备的选择）
    const payload = {
      "ccf:filters": { fields: ["人工智能"], type: "conf", level: "A", q: "" },
    };
    const r = await page.request.patch("/api/preferences", { data: payload });
    expect(r.status()).toBe(200);

    // 无 URL 参数访问 /ccf：应恢复服务器偏好，只显示人工智能分组
    await gotoReady(page, "/ccf");
    await expect(
      page.getByRole("heading", { name: "人工智能", level: 2 }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "计算机体系结构", level: 2 }),
    ).toHaveCount(0);

    // 清理服务器偏好（用例自清理，保持本地数据干净）
    await page.request.patch("/api/preferences", {
      data: { "ccf:filters": null },
    });
  });
});

test.describe("Deadline 手动同步（主人专属）", () => {
  test.skip(!totpSecret, "未配置 TOTP_SECRET，跳过登录测试");

  test("游客访问 /deadlines：无同步按钮", async ({ page }) => {
    await gotoReady(page, "/deadlines");
    await expect(
      page.getByRole("button", { name: "立即同步" }),
    ).toHaveCount(0);
  });

  test("登录后访问 /deadlines：同步按钮可见", async ({ page }) => {
    const code = new TOTP({ secret: totpSecret! }).generate();
    await loginWithCode(page, code);

    await gotoReady(page, "/deadlines");
    await expect(
      page.getByRole("button", { name: "立即同步" }),
    ).toBeVisible();
  });

  test("游客调用 CalDAV API 返回 401", async ({ request }) => {
    const r = await request.post("/api/deadlines/caldav", {
      data: {
        a: "TEST",
        n: "Test",
        year: 2027,
        label: "Paper",
        utc: 1759363199000,
      },
    });
    expect(r.status()).toBe(401);
  });

  test("游客：日历动作只有 Google 日历 / 下载 .ics（卡片菜单 + 弹窗下拉）", async ({
    page,
  }) => {
    const card = page.locator(".grid.grid-cols-1 [data-slot=card]").first();
    await gotoReady(page, "/deadlines");

    // 卡片右下角：选项式下拉
    await card.getByRole("button", { name: "加入日历" }).click();
    await expect(
      page.getByRole("menuitem", { name: "添加到我的日历" }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("menuitem", { name: "Google 日历" }),
    ).toBeVisible();
    await expect(
      page.getByRole("menuitem", { name: "下载 .ics" }),
    ).toBeVisible();
    await page.keyboard.press("Escape");

    // 点卡片 → 普通详情（无勾选、无「添加选中的 N 个」），右下角同样是选项式下拉
    await card.locator("[data-slot=deadline-card-title]").click();
    const dialog = page.locator("[data-slot=dialog-content]");
    await expect(dialog.locator("[data-slot=dialog-title]")).toBeVisible();
    await expect(dialog.locator("input[type=checkbox]")).toHaveCount(0);
    await expect(
      dialog.getByRole("button", { name: /添加选中的/ }),
    ).toHaveCount(0);
    await dialog.getByRole("button", { name: "加入日历" }).click();
    await expect(
      page.getByRole("menuitem", { name: "下载 .ics" }),
    ).toBeVisible();
  });

  test("站主：图标进勾选态；点卡片进普通详情（再点「添加到我的日历」才勾选）", async ({
    page,
  }) => {
    const code = new TOTP({ secret: totpSecret! }).generate();
    await loginWithCode(page, code);
    await gotoReady(page, "/deadlines");

    const card = page.locator(".grid.grid-cols-1 [data-slot=card]").first();
    const dialog = page.locator("[data-slot=dialog-content]");
    const boxes = dialog.locator("input[type=checkbox]");
    const submit = dialog.getByRole("button", { name: /添加选中的/ });

    // ① 点卡片右下角日历图标 → 直接进勾选态（默认全选、含已过节点）
    const icon = card.getByRole("button", { name: "添加到我的日历" });
    await expect(icon).not.toHaveAttribute("aria-haspopup", "menu");
    await icon.click();
    await expect(dialog.locator("[data-slot=dialog-title]")).toBeVisible();
    expect(await boxes.count()).toBeGreaterThan(0);
    for (const box of await boxes.all()) {
      await expect(box).toBeChecked();
    }
    await expect(submit).toBeEnabled();
    await boxes.first().uncheck();
    await expect(submit).toContainText(String((await boxes.count()) - 1));
    await dialog.getByRole("button", { name: "清空" }).click();
    await expect(submit).toBeDisabled();
    await page.keyboard.press("Escape");

    // ② 点卡片 → 普通详情：没有复选框，右下角是「添加到我的日历」
    await card.locator("[data-slot=deadline-card-title]").click();
    await expect(dialog.locator("[data-slot=dialog-title]")).toBeVisible();
    await expect(boxes).toHaveCount(0);
    await expect(submit).toHaveCount(0);
    await dialog.getByRole("button", { name: "添加到我的日历" }).click();
    await expect(boxes.first()).toBeChecked();
  });

  test("提交勾选：成功后关闭弹窗，且 toast 图层在弹窗之上", async ({ page }) => {
    const code = new TOTP({ secret: totpSecret! }).generate();
    // ⚠ 打桩写入 API：本用例只验证交互与图层，不碰真实日历
    await page.route("**/api/deadlines/caldav", (route) =>
      route.fulfill({ json: { ok: true, added: 2, failed: 0 } }),
    );
    await loginWithCode(page, code);
    await gotoReady(page, "/deadlines");

    const card = page.locator(".grid.grid-cols-1 [data-slot=card]").first();
    await card.getByRole("button", { name: "添加到我的日历" }).click();
    const dialog = page.locator("[data-slot=dialog-content]");
    const submit = dialog.getByRole("button", { name: /添加选中的/ });
    await expect(submit).toBeEnabled();

    // 弹窗打开时断言图层：toast 视口必须高于弹窗。
    // ⚠ 曾两者同为 z-50，而弹窗门户在 DOM 中排在 toast 门户之后 → 成功提示被
    //   弹窗遮罩整个盖住（toast 项自身的 z-1000 只在视口层叠上下文内有效）。
    const z = await page.evaluate(() => ({
      toast: getComputedStyle(
        document.querySelector("[data-slot=toast-viewport]")!,
      ).zIndex,
      dialog: getComputedStyle(
        document.querySelector("[data-slot=dialog-content]")!,
      ).zIndex,
    }));
    expect(Number(z.toast)).toBeGreaterThan(Number(z.dialog));

    await submit.click();
    // 成功后弹窗关闭（用户指定：勾选窗口职责已完成，不该继续挡着）
    await expect(dialog).toHaveCount(0);
    await expect(page.locator("[data-slot=toast-title]")).toContainText(
      "已添加 2 个日程",
    );
    // toast 未被遮挡：其中心点命中的元素仍属于 toast 自身
    const coveredBy = await page.evaluate(() => {
      const t = document.querySelector("[data-slot=toast-title]")!;
      const r = t.getBoundingClientRect();
      const el = document.elementFromPoint(
        r.left + r.width / 2,
        r.top + r.height / 2,
      );
      if (el?.closest("[data-slot=toast]")) return null;
      return el?.getAttribute("data-slot") ?? el?.tagName ?? null;
    });
    expect(coveredBy).toBeNull();
  });

  test("批量写入会议节点：同届同类型不同日期各自独立（UID 消歧）", async ({
    page,
  }) => {
    const code = new TOTP({ secret: totpSecret! }).generate();
    await loginWithCode(page, code);

    // 用虚构会议（API 不校验是否在会议数据里）验证两件事：
    // ① 一次请求写入多个节点；② 同届同类型但日期不同的节点 UID 不冲突——
    //    旧 UID 方案（缩写-年份-类型[-轮次]）下两条会撞成同一个键、只剩一条
    //    （ccfddl 的轮次备注 61% 为空，NSDI/FAST 的一年两轮正是这种情况）。
    const nodes = [
      { utc: Date.UTC(2099, 0, 5, 15, 59, 59), labelKey: "paper", day: "2099-01-05" },
      { utc: Date.UTC(2099, 5, 5, 15, 59, 59), labelKey: "paper", day: "2099-06-05" },
    ];
    const r = await page.request.post("/api/deadlines/caldav", {
      data: {
        a: "ZZTEST",
        n: "E2E Test Conference",
        year: 2099,
        // 带逗号的地点：用于验证原始 ICS 里**不做** `\,` 转义（见下方断言）
        place: "Providence, RI, USA",
        nodes,
      },
    });
    test.skip(r.status() === 503, "未配置 CalDAV 凭证");
    expect(r.status()).toBe(200);
    expect(((await r.json()) as { added: number }).added).toBe(2);

    // 原始 ICS 里的**地点**：逗号已改写为中点，且**完整未被截断**。
    // 两个雷区都在这一行上：
    //   ① Radicale 用 vobject 校验并**重新序列化** item，而 vobject 把裸逗号当列表
    //      分隔符只保留第一项 → `LOCATION:Providence, RI, USA` 会静默变成
    //      `LOCATION:Providence`（丢数据）；所以逗号必须转义成 `\,`；
    //   ② 但**不做反转义的客户端**（手机端华为/鸿蒙日历）会把 `\,` 原样显示出来
    //      （用户报障）——网页端与桌面客户端都会反转义，故只有手机端暴露。
    // 两头夹住 → 地点必须**不含逗号**（改写为中点，与站内 `ADMA 2026 · 全文` 一致）。
    const rawIcs = readRawIcs("zztest-2099");
    expect(rawIcs, "地点的逗号应改写为中点").toContain(
      "LOCATION:Providence · RI · USA",
    );
    expect(
      rawIcs,
      "地点里不得留下 `\\,` / `\\;`（不做反转义的手机端客户端会原样显示）",
    ).not.toMatch(/LOCATION:.*\\[,;]/);
    expect(rawIcs, "事件其余字段不得被截断/改写").toContain(
      "SUMMARY:ZZTEST 2099 · Full Paper",
    );

    const list = await page.request.get(
      "/api/calendar?start=2099-01-01&end=2099-07-01",
    );
    const uids: string[] = (
      ((await list.json()) as { events?: { uid: string }[] }).events ?? []
    )
      .map((e) => e.uid)
      .filter((u) => u.startsWith("zztest"));
    expect(uids).toHaveLength(2);

    // 用例自清理（失败残留时：删 <uid>.ics，或在日历页手动删除）
    for (const uid of uids) {
      await page.request.delete(`/api/calendar/events/${encodeURIComponent(uid)}`);
    }
  });
});

test.describe("我的日历（主人专属）", () => {
  test.skip(!totpSecret, "未配置 TOTP_SECRET，跳过登录测试");

  test("游客访问 /calendar 被重定向到登录页", async ({ page }) => {
    await page.goto("/calendar");
    await expect(page).toHaveURL(/\/login$/);
  });

  test("游客调用日历 API 返回 401", async ({ request }) => {
    const r = await request.get("/api/calendar?start=2026-01-01&end=2026-02-01");
    expect(r.status()).toBe(401);
  });

  test("游客删除日历日程返回 401", async ({ request }) => {
    const r = await request.delete("/api/calendar/events/test-uid-401");
    expect(r.status()).toBe(401);
  });

  test("登录后未配置凭证时删除日历日程返回 503", async ({ page }) => {
    const code = new TOTP({ secret: totpSecret! }).generate();
    await loginWithCode(page, code);

    const r = await page.request.delete("/api/calendar/events/test-uid-503");
    // 本地 e2e 无凭证 → 503（CalDAV 服务未配置）；
    // 生产冒烟有凭证 → 按 UID 查无此事件 → 404（删除流程走到位）
    expect([503, 404]).toContain(r.status());
  });

  test("登录后顶部导航显示「日历」入口", async ({ page }) => {
    const code = new TOTP({ secret: totpSecret! }).generate();
    await loginWithCode(page, code);

    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(page.getByRole("link", { name: "速记" })).toBeVisible();
    await expect(page.getByRole("link", { name: "日历" })).toBeVisible();
    // 未登录时导航栏无「日历」入口
  });

  test("游客导航栏无「日历」入口", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/");
    await expect(page.getByRole("link", { name: "日历" })).toHaveCount(0);
  });

  test("登录后访问 /calendar：页面 200 + 月视图可见", async ({ page }) => {
    const code = new TOTP({ secret: totpSecret! }).generate();
    await loginWithCode(page, code);
    test.skip(!(await calendarAvailable(page)), "日历服务不可用（本地需先 docker start <radicale 容器>）");

    const res = await page.goto("/calendar", { waitUntil: "domcontentloaded" });
    expect(res?.status()).toBe(200);
    await expect(page.getByRole("heading", { name: "我的日历", level: 1 })).toBeVisible();
    // 月视图工具栏：跳转按钮 + 月份标题 + 周表头
    await expect(page.getByRole("button", { name: "今日" })).toBeVisible();
    await expect(page.getByRole("button", { name: "本月" })).toBeVisible();
    await expect(page.getByRole("button", { name: "上个月" })).toBeVisible();
    await expect(page.getByRole("button", { name: "下个月" })).toBeVisible();
    // 周表头（默认统一周日开始）——限定在月视图网格内（下方事件列表日期块也有「周日」字样）
    await expect(
      page
        .locator("[data-slot=event-calendar-month-header]")
        .getByText("周日", { exact: true }),
    ).toBeVisible();
  });

  test("日历读取合并 agent-schedule 集合；agent 日程可按 UID 读取备注、删除", async ({ page }) => {
    const code = new TOTP({ secret: totpSecret! }).generate();
    await loginWithCode(page, code);
    test.skip(!(await calendarAvailable(page)), "日历服务不可用（本地需先 docker start <radicale 容器>）");
    test.skip(!!process.env.E2E_BASE_URL, "直接写本地 Radicale 的用例只在本地/CI 跑");
    const caldav = caldavTestConfig();
    test.skip(!caldav, "缺少 CALDAV_URL / CALDAV_USER / CALDAV_PASSWORD（本地 .env 或 CI env）");
    if (!caldav) return;

    const auth = `Basic ${Buffer.from(`${caldav.user}:${caldav.password}`).toString("base64")}`;
    const collection = `${caldav.url}/${encodeURIComponent(caldav.user)}/agent-schedule/`;
    // CI 只预置了 conference-ddl；agent-schedule 按需 MKCOL（已存在时的 405/409 忽略）
    const mkcol = await fetch(collection, {
      method: "MKCOL",
      headers: { Authorization: auth, "Content-Type": "application/xml; charset=utf-8" },
      body: '<?xml version="1.0" encoding="utf-8" ?><D:mkcol xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:set><D:prop><D:resourcetype><D:collection/><C:calendar/></D:resourcetype></D:prop></D:set></D:mkcol>',
    });
    expect([201, 405, 409]).toContain(mkcol.status);

    const uid = `e2e-agent-schedule-${Date.now()}`;
    const ics = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//e2e//agent-schedule//CN",
      "BEGIN:VEVENT",
      `UID:${uid}`,
      "DTSTAMP:20990101T000000Z",
      "DTSTART:20990102T010000Z",
      "DTEND:20990102T020000Z",
      `SUMMARY:${uid}`,
      "END:VEVENT",
      "END:VCALENDAR",
      "",
    ].join("\r\n");
    const put = await fetch(`${collection}${encodeURIComponent(uid)}.ics`, {
      method: "PUT",
      headers: { Authorization: auth, "Content-Type": "text/calendar; charset=utf-8" },
      body: ics,
    });
    expect([200, 201, 204]).toContain(put.status);

    try {
      const list = await page.request.get(
        "/api/calendar?start=2099-01-01&end=2099-01-03&v=e2e-agent-schedule",
      );
      expect(list.status()).toBe(200);
      const events = ((await list.json()) as { events: { uid: string; summary: string }[] }).events;
      const added = events.find((e) => e.uid === uid);
      expect(added?.summary).toBe(uid);

      const note = `e2e agent 备注 ${Date.now()}`;
      const putNote = await page.request.put(`/api/calendar/events/${encodeURIComponent(uid)}`, {
        data: { note },
      });
      expect(putNote.status()).toBe(200);

      const afterNote = await page.request.get(
        "/api/calendar?start=2099-01-01&end=2099-01-03&v=e2e-agent-schedule-note",
      );
      const withNote = ((await afterNote.json()) as { events: { uid: string; description?: string }[] }).events.find(
        (e) => e.uid === uid,
      );
      expect(withNote?.description).toBe(note);

      const del = await page.request.delete(`/api/calendar/events/${encodeURIComponent(uid)}`);
      expect(del.status()).toBe(200);
    } finally {
      // 失败残留也清掉（已删则 404，忽略）
      await page.request.delete(`/api/calendar/events/${encodeURIComponent(uid)}`).catch(() => {});
    }
  });

  test("待确认日程：展示 agent 建议，确认 / 忽略后从列表移除", async ({ page }) => {
    const code = new TOTP({ secret: totpSecret! }).generate();
    await loginWithCode(page, code);
    test.skip(!(await calendarAvailable(page)), "日历服务不可用（本地需先 docker start <radicale 容器>）");

    let suggestions = [
      {
        id: 101,
        messageId: null,
        title: "待确认的测试讲座",
        start: "2099-05-01T10:00:00+08:00",
        end: "2099-05-01T11:30:00+08:00",
        location: "一丹图书馆",
        description: null,
        reason: "公开讲座，是否参加由你决定",
        sourceSubject: null,
        createdAt: "2099-04-01T00:00:00.000Z",
      },
      {
        id: 102,
        messageId: null,
        title: "待确认的测试活动",
        start: "2099-05-02T14:00:00+08:00",
        end: null,
        location: null,
        description: null,
        reason: "可选活动，建议确认",
        sourceSubject: null,
        createdAt: "2099-04-01T00:00:01.000Z",
      },
    ];
    const actions: string[] = [];
    await page.route("**/api/mail/agent/event-suggestions", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ items: suggestions }),
      }),
    );
    await page.route("**/api/mail/agent/event-suggestions/101/confirm", (route) => {
      actions.push("confirm:101");
      suggestions = suggestions.filter((s) => s.id !== 101);
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, suggestionId: 101, uid: "e2e-suggestion-uid" }),
      });
    });
    await page.route("**/api/mail/agent/event-suggestions/102/discard", (route) => {
      actions.push("discard:102");
      suggestions = suggestions.filter((s) => s.id !== 102);
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, suggestionId: 102 }),
      });
    });

    await page.goto("/calendar", { waitUntil: "domcontentloaded" });
    await waitForHydration(page);
    const section = page.locator('[data-slot="calendar-suggestions"]');
    await expect(section).toBeVisible();
    await expect(section).toContainText("待确认的测试讲座");
    await expect(section).toContainText("公开讲座，是否参加由你决定");
    await expect(section).toContainText("待确认的测试活动");

    await section.getByRole("button", { name: "添加到日历" }).first().click();
    await expect.poll(() => actions).toEqual(["confirm:101"]);
    await expect(section).not.toContainText("待确认的测试讲座");
    await expect(section).toContainText("待确认的测试活动");

    await section.getByRole("button", { name: "忽略" }).click();
    await expect.poll(() => actions).toEqual(["confirm:101", "discard:102"]);
    await expect(section).toHaveCount(0);
  });

  test("加载态：数据到达前给出可见提示（网格降透明度 + 「正在读取日程…」）", async ({ page }) => {
    const code = new TOTP({ secret: totpSecret! }).generate();
    await loginWithCode(page, code);
    test.skip(!(await calendarAvailable(page)), "日历服务不可用（本地需先 docker start <radicale 容器>）");
    // 人为延迟日历接口，观察中间态（6s 足够宽：hydration 后才发请求，断言在其后立刻执行）
    await page.route("**/api/calendar?*", async (route) => {
      await new Promise((r) => setTimeout(r, 6000));
      await route.continue();
    });
    await page.goto("/calendar", { waitUntil: "domcontentloaded" });
    await waitForHydration(page);

    // ① 月视图网格：REUI 用 data-loading + 降透明度表示加载中
    const grid = page.locator("[data-slot=event-calendar-content]");
    await expect(grid).toHaveAttribute("data-loading", "true");
    const dimmed = await grid.evaluate((el) => Number(getComputedStyle(el).opacity));
    expect(dimmed, "加载中网格应被压暗（避免看起来像「本月没有日程」）").toBeLessThan(1);
    // ② 列表区：spinner + 本地化文案（曾硬编码英文 aria-label="Loading"）
    await expect(page.getByText("正在读取日程…").first()).toBeVisible();
    const spinner = page.locator('[data-slot="spinner"][role="status"]').first();
    await expect(spinner).toHaveAttribute("aria-label", "正在读取日程…");

    // ③ 加载完成后提示消失，且不残留 data-loading
    await expect(page.getByText("正在读取日程…")).toHaveCount(0, { timeout: 20_000 });
    await expect(grid).not.toHaveAttribute("data-loading", "true");
  });

  test("周起始日设置：默认周日，可切换为周一并实时生效", async ({ page }) => {
    const code = new TOTP({ secret: totpSecret! }).generate();
    await loginWithCode(page, code);
    test.skip(!(await calendarAvailable(page)), "日历服务不可用（本地需先 docker start <radicale 容器>）");
    // 重置为默认周日（防御上次运行残留的 monday 偏好）
    await page.request.patch("/api/preferences", {
      data: { "calendar:weekStart": "sunday" },
    });
    await gotoReady(page, "/calendar");

    const header = page.locator("[data-slot=event-calendar-month-header]");
    // 第一列表头即每周起始日（zh/en 默认统一周日）。注意 cell 内含窄屏缩写
    // span（display:none），toHaveText 会拼上缩写（「周日日」），须用按可见
    // 文本匹配的 getByText（旧断言「周一」表头同款写法）
    const firstHeader = header.getByText("周日", { exact: true }).first();
    await expect(firstHeader).toBeVisible();

    // 设置中切换为周一 → 表头实时更新（偏好广播，无需刷新）。
    // 周起始控件是 shadcn Tabs（Base UI），触发项可访问性 role 为 tab
    // ⚠ 关闭入口只有弹窗右上角的 X（`[data-slot=dialog-close]`）——底部那个与 X
    // 重复的「关闭」按钮已删除（用户指定），勿改回 `getByRole("button", { name: "关闭" })`
    const closeDialog = page.locator("[data-slot=dialog-close]");
    await page.getByRole("button", { name: "设置" }).click();
    await expect(page.getByRole("button", { name: "关闭" })).toHaveCount(0);
    await page.getByRole("tab", { name: "周一" }).click();
    await closeDialog.click();
    await expect(
      header.getByText("周一", { exact: true }).first(),
    ).toBeVisible();

    // 恢复默认周日（用例自清理，避免影响其他用例的默认断言）。
    // UI 切换只改本地状态，防抖 PATCH 可能未落盘测试就结束，
    // 显式 API 写入确保服务器数据干净
    await page.getByRole("button", { name: "设置" }).click();
    await page.getByRole("tab", { name: "周日" }).click();
    await closeDialog.click();
    await expect(firstHeader).toBeVisible();
    const reset = await page.request.patch("/api/preferences", {
      data: { "calendar:weekStart": "sunday" },
    });
    expect(reset.status()).toBe(200);
  });

  test("点击日期格聚焦：下方联动显示当天日程，可返回总览", async ({ page }) => {
    const code = new TOTP({ secret: totpSecret! }).generate();
    await loginWithCode(page, code);
    test.skip(!(await calendarAvailable(page)), "日历服务不可用（本地需先 docker start <radicale 容器>）");
    await gotoReady(page, "/calendar");

    // 动态取「当月某日」（20 号，避免硬编码日期跨月失效）；
    // 日历页默认显示当前月（今天所在月）。REUI 标题格式 zh: yyyy年M月
    const now = new Date();
    const clickDay = now.getDate() <= 20 ? 20 : 15;
    const clickedDate = `${now.getFullYear()}年${now.getMonth() + 1}月${clickDay}日`;

    // 默认未聚焦：下方显示本月及未来日程总览
    await expect(
      page.getByRole("heading", { name: "本月及未来日程" }),
    ).toBeVisible();

    // 日期格用 dispatchEvent 派发（REUI cell 的可操作性检查会超时），必须在
    // hydration 完成后才能命中 onSlotClick——上面的 gotoReady 已确保
    // （原实现是这里 `waitForTimeout(1000)` 定时等待）

    /** 点击当月某日日期格（聚焦/取消聚焦）——REUI 月视图 cell：非当月带
        data-outside，日期号在 [data-slot=event-calendar-month-day-number] */
    const clickCell = () =>
      page.evaluate((day) => {
        const cells = Array.from(
          document.querySelectorAll("[data-slot=event-calendar-month-cell]"),
        );
        const cell = cells.find(
          (x) =>
            !x.hasAttribute("data-outside") &&
            x.querySelector("[data-slot=event-calendar-month-day-number]")
              ?.textContent === String(day),
        );
        cell?.dispatchEvent(
          new MouseEvent("click", { bubbles: true, cancelable: true }),
        );
      }, clickDay);

    await clickCell();

    // 下方切换为当天日程 + 显示全部按钮（双向联动）
    await expect(
      page.getByRole("heading", { name: new RegExp(clickedDate) }),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "显示全部" })).toBeVisible();

    // 再次点击同一日期格 → 取消聚焦，回到总览
    await clickCell();
    await expect(
      page.getByRole("heading", { name: "本月及未来日程" }),
    ).toBeVisible();

    // 「显示全部」按钮同样可返回总览
    await clickCell();
    await page.getByRole("button", { name: "显示全部" }).click();
    await expect(
      page.getByRole("heading", { name: "本月及未来日程" }),
    ).toBeVisible();

    // 翻月联动（bug 回归）：聚焦某天后点「下个月」→ 列表联动取消聚焦，
    // 切回「本月及未来日程」总览（曾停留在原日期列表不联动）
    await clickCell();
    await expect(
      page.getByRole("heading", { name: new RegExp(clickedDate) }),
    ).toBeVisible();
    await page.getByRole("button", { name: "下个月" }).click();
    await expect(
      page.getByRole("heading", { name: "本月及未来日程" }),
    ).toBeVisible();
  });

  /**
   * 手机端月视图 = 「颜色点」密度。
   *
   * 窄屏格宽只有约 45~49px（桌面 139px），同一个 chip 里的标题只会剩下两三个字
   * 加一个截断号，既读不出信息又白占一行高度 → 窄屏把日程退化为**类别色圆点**，
   * 文字整体隐藏，但 chip 由 REUI 生成的 `aria-label`（含完整标题与时间）保留，
   * 点圆点仍打开详情弹窗。跨天/全天条同理去掉文字、压扁成色条（跨度本身就是信息）。
   *
   * 这条用例锁三件事（都做过反向验证）：
   *   ① 圆点尺寸/形状/颜色与图例同色，且**完全落在格子内容区内**、不与日号重叠
   *      ——「跨天条车道占位 + 圆点行 + 「+N」行」的纵向预算曾算错两次（溢出 3px
   *      / 360px 视口溢出 12px），两次都是靠断言里的 `overflow` 抓出来的；
   *   ② 「+N 更多」在窄屏是「+N」（完整文案会超出格宽被截断），但可访问名仍是
   *      `labels.more` 的完整文案（REUI 在消费方自定义指示器时补 aria-label）；
   *   ③ 桌面端**不受影响**：chip 仍是带标题的完整胶囊、跨天条仍显示文字、高度 640。
   *
   * 数据用 `page.route` 打桩（不写真实日历数据）：某天 5 条不同类别的日程
   * （→ 3 个圆点 + 「+N」），外加一条跨天全天条与落在条下方的一条定时日程。
   */
  test("手机端月视图：日程退化为颜色点；桌面端仍显示标题", async ({ page }) => {
    const code = new TOTP({ secret: totpSecret! }).generate();
    await loginWithCode(page, code);
    test.skip(!(await calendarAvailable(page)), "日历服务不可用（本地需先 docker start <radicale 容器>）");

    const now = new Date();
    const y = now.getFullYear();
    const m = now.getMonth();
    const pad = (n: number) => String(n).padStart(2, "0");
    const dayStr = (d: number) => `${y}-${pad(m + 1)}-${pad(d)}`;
    const at = (d: number, h: number) => Date.UTC(y, m, d, h, 0, 0);
    const mk = (
      uid: string,
      summary: string,
      categories: string[],
      startUtc: number | null,
      endUtc: number | null,
      extra: Record<string, unknown> = {},
    ) => ({ uid, summary, categories, startUtc, endUtc, ...extra });

    const events = [
      // 同一天 5 条（不同类别 → 3 个圆点 + 「+N」）
      // ⚠ 不给 `confTitle`：chip 的可访问名取「洁净标题」优先，给了它就不再是 summary，
      //   下面的 `aria-label^=` 选择器会全都不中
      ...["abstract", "paper", "registration", "camera", "notification"].map((c, i) =>
        mk(`e2e-mobile-${c}`, `E2E MOBILE ${i}`, [c], at(12, 4 + i), at(12, 5 + i)),
      ),
      // 跨天全天条（5→7 日：allDayDate 首日 + start/end 定天数）
      mk("e2e-mobile-bar", "E2E MOBILE BAR", ["paper"], Date.UTC(y, m, 5), Date.UTC(y, m, 7), {
        allDayDate: dayStr(5),
      }),
      // 落在条下方的那一天（车道占位 + 圆点行必须同时装进内容区）
      mk("e2e-mobile-bar-day", "E2E MOBILE BAR DAY", ["camera"], at(6, 6), at(6, 7)),
    ];
    await page.route("**/api/calendar?*", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ events }),
      });
    });

    /** 圆点几何：尺寸/形状/是否落在内容区内/是否压到日号 */
    const dotGeometry = (page: Page, selector: string) =>
      page.locator(selector).first().evaluate((el) => {
        const content = el.parentElement as HTMLElement;
        const cell = el.closest("[data-slot=event-calendar-month-cell]")!;
        const r = el.getBoundingClientRect();
        const cr = content.getBoundingClientRect();
        const dr = cell
          .querySelector("[data-slot=event-calendar-month-day-number]")!
          .getBoundingClientRect();
        const cs = getComputedStyle(el);
        return {
          w: Math.round(r.width),
          h: Math.round(r.height),
          radius: cs.borderRadius,
          bg: cs.backgroundColor,
          childDisplay: getComputedStyle(el.firstElementChild!).display,
          insideContent: r.top >= cr.top - 1 && r.bottom <= cr.bottom + 1,
          clearOfDayNumber: r.bottom <= dr.top + 0.5 || r.right <= dr.left + 0.5,
          contentOverflow: content.scrollHeight - content.clientHeight,
          label: el.getAttribute("aria-label"),
        };
      });

    await page.setViewportSize({ width: 390, height: 844 });
    await gotoReady(page, "/calendar");

    // ① 圆点：8px（size-2）才在 360px 视口（内容区 33~37px）里同行放得下 3 枚
    //    （曾用 10px → 360px 下换行并溢出 12px）
    const dot = await dotGeometry(
      page,
      '[data-slot=event-calendar-month-cell] [data-slot=event-calendar-event][aria-label^="E2E MOBILE 0"]',
    );
    expect(dot.w, "圆点应为 8px（size-2，与图例同尺寸）").toBe(8);
    expect(dot.h).toBe(8);
    expect(dot.radius).toBe("9999px");
    expect(dot.childDisplay, "圆点内不该再渲染图标/标题").toBe("none");
    expect(dot.insideContent, "圆点必须完整落在格子内容区内").toBe(true);
    expect(dot.clearOfDayNumber, "圆点不得压到日号").toBe(true);
    expect(dot.contentOverflow, "格子内容不得溢出（会静默裁掉圆点）").toBeLessThanOrEqual(1);
    // 视觉退化不影响读屏：可访问名仍是完整标题 + 时间
    expect(dot.label).toMatch(/^E2E MOBILE \d, .+/);

    // ② 跨天条：压扁为无文字色条；同一天的定时日程（条下方）同样放得下
    const bar = await page
      .locator("[data-slot=event-calendar-month-bar-overlay] [data-slot=event-calendar-event]")
      .first()
      .evaluate((el) => ({
        h: Math.round(el.getBoundingClientRect().height),
        childDisplay: getComputedStyle(el.firstElementChild!).display,
      }));
    expect(bar.h, "窄屏条带应压扁（桌面 26px）").toBeLessThanOrEqual(20);
    expect(bar.childDisplay, "窄屏条带不显示文字（跨度本身即信息）").toBe("none");
    const underBar = await dotGeometry(
      page,
      '[data-slot=event-calendar-month-cell] [data-slot=event-calendar-event][aria-label^="E2E MOBILE BAR DAY"]',
    );
    expect(underBar.insideContent, "条带车道下方的圆点仍须落在内容区内").toBe(true);
    expect(underBar.contentOverflow).toBeLessThanOrEqual(1);

    // ③ 「+N 更多」：窄屏显示「+N」，可访问名仍是完整文案
    //    （限定在含第 12 日圆点的那一格，「+N」计数才确定 = 5 − 3）
    const more = page
      .locator('[data-slot=event-calendar-month-cell]:has([aria-label^="E2E MOBILE 0"])')
      .locator("[data-slot=event-calendar-more]");
    await expect(more).toHaveAttribute("aria-label", "还有 2 个");
    const visibleMoreText = await more.evaluate((el) =>
      [...el.children]
        .filter((c) => getComputedStyle(c).display !== "none")
        .map((c) => c.textContent)
        .join(""),
    );
    expect(visibleMoreText, "窄屏用紧凑的「+N」标签").toBe("+2");

    // ④ 图例与网格同色（颜色是窄屏唯一的类别索引）
    const colors = await page.evaluate(() => ({
      dots: [...document.querySelectorAll("[data-slot=event-calendar-month-cell] [data-slot=event-calendar-event]")].map(
        (el) => getComputedStyle(el).backgroundColor,
      ),
      legend: [...document.querySelectorAll("[data-slot=calendar-legend-dot]")].map(
        (el) => getComputedStyle(el).backgroundColor,
      ),
    }));
    expect(colors.legend.length).toBe(6);
    for (const c of new Set(colors.dots)) {
      expect(colors.legend, `圆点色 ${c} 必须能在图例里找到`).toContain(c);
    }

    // ⑤ 桌面端不受影响：完整胶囊（标题可见）、条带带文字、高度 640
    await page.setViewportSize({ width: 1280, height: 800 });
    await gotoReady(page, "/calendar");
    const desktopDot = await dotGeometry(
      page,
      '[data-slot=event-calendar-month-cell] [data-slot=event-calendar-event][aria-label^="E2E MOBILE 0"]',
    );
    expect(desktopDot.w, "桌面端仍是完整 chip").toBeGreaterThan(60);
    expect(desktopDot.childDisplay).toBe("flex");
    const desktopBar = await page
      .locator("[data-slot=event-calendar-month-bar-overlay] [data-slot=event-calendar-event]")
      .first()
      .evaluate((el) => getComputedStyle(el.firstElementChild!).display);
    expect(desktopBar, "桌面端条带仍显示文字").toBe("flex");
    expect(
      await page.locator("[data-slot=event-calendar]").evaluate((el) => Math.round(el.getBoundingClientRect().height)),
      "桌面月视图高度保持 640",
    ).toBe(640);
  });

  test("会议节点日程弹窗：显示该届会议时间线，可跳转同届其它节点日程", async ({ page }) => {
    const code = new TOTP({ secret: totpSecret! }).generate();
    await loginWithCode(page, code);
    test.skip(!(await calendarAvailable(page)), "日历服务不可用（本地需先 docker start <radicale 容器>）");

    // 找一对「同一届会议的节点日程」（时间线跳转需要成对数据），且该届**同时含
    // 已过与尚未发生的节点**（线段深浅断言需要两类线段才能比对）：
    // 取本月 1 日 ~ 之后 7 个月末（与页面下方列表同范围）
    const now = new Date();
    const fmt = (d: Date) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const res = await page.request.get(
      `/api/calendar?start=${fmt(new Date(now.getFullYear(), now.getMonth(), 1))}&end=${fmt(new Date(now.getFullYear(), now.getMonth() + 7, 0))}&v=e2e-timeline`,
    );
    const events = (
      (await res.json()) as {
        events?: Array<{
          uid: string;
          summary: string;
          confTitle?: string;
          startUtc?: number | null;
          conference?: { abbr: string; year: number; nodes: { utc: number }[] };
        }>;
      }
    ).events ?? [];
    const target = events.find(
      (ev) =>
        ev.conference &&
        ev.conference.nodes.length >= 2 &&
        ev.conference.nodes.some((n) => n.utc <= now.getTime()) &&
        ev.conference.nodes.some((n) => n.utc > now.getTime()) &&
        events.some(
          (other) =>
            other.uid !== ev.uid &&
            other.conference?.abbr === ev.conference!.abbr &&
            other.conference.year === ev.conference!.year,
        ),
    );
    test.skip(
      !target,
      "当前日历里没有「同一届会议有多条节点日程且跨已过/未发生」的数据",
    );
    // 各节点是否已过（用于线段深浅比对；与组件内 `utc <= now` 同一判据）
    const nodeStates = target!.conference!.nodes.map((n) => n.utc <= now.getTime());
    // 目标筛选已保证两类节点都存在，分界列必落在 (0, n) 开区间内
    expect(nodeStates).toContain(true);
    expect(nodeStates).toContain(false);

    await gotoReady(page, "/calendar");

    // 下方「本月及未来日程」的行与「当天日程」一致：点击直接打开详情弹窗
    // （曾为跳转语义：聚焦该日、再点当天那行）
    const confTitle = target!.confTitle ?? target!.summary;
    await page
      .locator("main button:not([data-slot])")
      .filter({ hasText: confTitle })
      .first()
      .click();

    const timeline = page.locator("[data-slot=appointment-timeline]");
    await expect(timeline).toBeVisible();
    // 关闭入口只有一个（右上角 X）：底部那个与 X 重复的「关闭」按钮已删除（用户指定）
    await expect(page.getByRole("button", { name: "关闭" })).toHaveCount(0);
    await expect(timeline.getByText("会议时间线")).toBeVisible();
    // 节点列数与会议数据一致（另有恰好一个「今天」列）；「当前节点」有且只有一个
    await expect(timeline.locator("[data-slot=timeline-node]")).toHaveCount(
      target!.conference!.nodes.length,
    );
    await expect(timeline.locator("[data-slot=timeline-today]")).toHaveCount(1);
    await expect(timeline.locator("[aria-current=true]")).toHaveCount(1);

    // **竖向**时间线：各行（节点行 + 「今天」行）左缘对齐、top 递增；
    // 每个节点行都带悬浮详情（title）
    const columns = await timeline.locator("li").evaluateAll((els) =>
      els.map((el) => {
        const r = el.getBoundingClientRect();
        return {
          top: Math.round(r.top),
          left: Math.round(r.left),
          isToday: el.getAttribute("data-slot") === "timeline-today",
          title:
            el.getAttribute("data-slot") === "timeline-today"
              ? "（今天列无需悬浮详情）"
              : (el.querySelector("button, div")?.getAttribute("title") ?? ""),
        };
      }),
    );
    expect(new Set(columns.map((c) => c.left)).size).toBe(1);
    expect(columns.every((c, i) => i === 0 || c.top > columns[i - 1].top)).toBe(true);
    expect(columns.every((c) => c.title.length > 0)).toBe(true);
    expect(columns.filter((c) => c.isToday)).toHaveLength(1);

    // 回归：轴线深浅的判据是**「今天」标记的位置**——标记左侧一律浅、右侧一律深；
    // 且轴线**不得被所在列的 `opacity` 淡化**（曾把「已发生」的淡化下在整列 `opacity-55` 上，
    // 祖先 opacity 衰减了列内轴线半段，导致同一线段一半正常一半变淡）。故同时断三件事：
    //   ① 今天列自身：左半段比右半段亮（深度翻转点就在标记处）；
    //   ② 其它每个半段：在标记左侧的与「今天列左半段」同色、右侧的与「右半段」同色；
    //   ③ 从半段到 `ol`（不含 `ol`）的祖先 opacity 乘积恒为 1（没有列级淡化）。
    // ⚠ 不把弹窗自身的 opacity 计入——弹窗入场动画会让整棵树 opacity=0，那样断言会被空过；
    //   也不要用 `Math.max` 统计③（反向验证时实测会漏过「个别列被淡化」）。
    const toneAudit = await timeline.locator("ol").evaluate((ol) => {
      /** 合成到白底后的亮度（0-255）：越大越浅 */
      const lumOf = (css: string) => {
        const c = document.createElement("canvas");
        c.width = 1;
        c.height = 1;
        const ctx = c.getContext("2d")!;
        ctx.fillStyle = "#ffffff"; // 哨兵：非法颜色不会改变 fillStyle
        ctx.fillRect(0, 0, 1, 1);
        ctx.fillStyle = css;
        ctx.fillRect(0, 0, 1, 1);
        const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const ancestorOpacity = (el: Element) => {
        let a = 1;
        for (let p = el.parentElement; p && p !== ol; p = p.parentElement) {
          a *= Number(getComputedStyle(p).opacity || 1);
        }
        return a;
      };
      const cols = Array.from(ol.children);
      // 竖向：轴线列的直接子元素里，除圆（带 data-slot）以外的两个半段（上/下）。
      // ⚠ 不能按宽度过滤：虚线半段是 `w-0 border-l`（宽度 0），横向版的 `h-px` 过滤法会漏掉它。
      const halves = cols.map(
        (col) =>
          Array.from(col.querySelector("span[aria-hidden]")?.children ?? []).filter(
            (s) => !s.hasAttribute("data-slot"),
          ) as HTMLElement[],
      );
      const todayIdx = cols.findIndex(
        (c) => c.getAttribute("data-slot") === "timeline-today",
      );
      const isDashed = (el: HTMLElement) =>
        getComputedStyle(el).borderLeftStyle === "dashed";
      const lumOfHalf = (el: HTMLElement) =>
        lumOf(getComputedStyle(el).backgroundColor);
      const problems: string[] = [];
      let minAncestorOpacity = 1;
      let lightMax = -1;
      let darkMax = -1;
      // ① 同一线段由相邻两列的半段拼成：必须「同为虚线」或「同为实线且亮度相同」
      //    （曾因「整列 opacity 衰减轴线半段」出现一个线段两种颜色）
      for (let i = 0; i < halves.length - 1; i++) {
        const left = halves[i][1]; // 本行**下半段**
        const right = halves[i + 1][0]; // 下一行**上半段**
        if (!left || !right) continue;
        if (isDashed(left) !== isDashed(right)) {
          problems.push(`线段 ${i}-${i + 1}：虚/实线不一致`);
        } else if (
          !isDashed(left) &&
          Math.abs(lumOfHalf(left) - lumOfHalf(right)) > 0.5
        ) {
          problems.push(`线段 ${i}-${i + 1}：实线亮度不一致`);
        }
      }
      // ② 实线以「今天」标记为界：左侧浅、右侧深；③ 轴线不得被列级 opacity 淡化
      halves.forEach(([left, right], i) => {
        for (const [el, expectDark] of [
          [left, i > todayIdx],
          [right, i >= todayIdx],
        ] as const) {
          if (!el) continue;
          minAncestorOpacity = Math.min(minAncestorOpacity, ancestorOpacity(el));
          if (isDashed(el)) continue; // 虚线（同一天的两端）不参与深浅判定
          const lum = lumOfHalf(el);
          if (lum >= 254) continue; // 最外侧透明段（合成到白底后即白）
          if (expectDark) darkMax = Math.max(darkMax, lum);
          else lightMax = Math.max(lightMax, lum);
        }
      });
      return {
        problems,
        // 任一侧没有实线段时不做深浅比较（理论上是空过，避免误红）
        lightIsLighter:
          lightMax < 0 || darkMax < 0 ? true : lightMax > darkMax,
        minAncestorOpacity,
        hasDashed: halves.some(
          ([l, r]) => (l && isDashed(l)) || (r && isDashed(r)),
        ),
      };
    });
    expect(toneAudit.problems).toEqual([]);
    expect(toneAudit.lightIsLighter).toBe(true);
    expect(toneAudit.minAncestorOpacity).toBe(1);

    // 同一天的节点之间（含「今天」与其同天的节点）线段用**虚线**表示「零时间间隔」
    const localDayKey = (d: Date) =>
      `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
    const dashesExpected = await timeline.locator("ol").evaluate(
      (ol, arg: { nodeUtcs: number[]; todayKey: string }) => {
        // ⚠ 辅助函数必须定义在 evaluate 内部（浏览器侧），不能引用测试作用域的闭包
        const dayKey = (d: Date) =>
          `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
        // 与组件同一规则：节点列按顺序对应 nodes，「今天」列即今天
        const cols = Array.from(ol.children);
        let nodeCursor = 0;
        const days = cols.map((col) =>
          col.getAttribute("data-slot") === "timeline-today"
            ? arg.todayKey
            : dayKey(new Date(arg.nodeUtcs[nodeCursor++] ?? 0)),
        );
        let expected = 0;
        for (let i = 0; i < days.length - 1; i++) {
          if (days[i] === days[i + 1]) expected++;
        }
        return expected;
      },
      {
        nodeUtcs: target!.conference!.nodes.map((n) => n.utc),
        todayKey: localDayKey(new Date()),
      },
    );
    // 每个「同一天」的线段贡献两个虚线半段
    const dashedHalfCount = await timeline
      .locator("ol")
      .evaluate(
        (ol) =>
          Array.from(ol.querySelectorAll("span[aria-hidden] > span")).filter(
            (s) => getComputedStyle(s).borderLeftStyle === "dashed",
          ).length,
      );
    expect(dashedHalfCount).toBe(dashesExpected * 2);
    expect(toneAudit.hasDashed).toBe(dashesExpected > 0);

    // 视觉语义（用户指定，**两条独立通道**）：
    //   ① 光晕（圆外那圈更大更淡的圆环）= **正在查看的那一天**的全部节点（日粒度），
    //      与时间无关；`aria-current` 仍只标记**精确命中**的那一个（a11y 的「当前项」唯一）；
    //   ② 时间通道：今天之前淡化、今天日期加重（高亮）、今天之后正常。
    // 两者可同时生效（看的这条在今天之前 = 有光晕 + 已淡化），故分开断言。
    const daySeqOf = (utc: number) => {
      const d = new Date(utc);
      return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
    };
    const todaySeq = daySeqOf(now.getTime());
    const nodeDaySeq = target!.conference!.nodes.map((n) => daySeqOf(n.utc));
    // ① 光晕只给**点开的那一个**节点（用户指定）——「我在看哪条」必须唯一；
    //    同日多条节点日程（Poster / Encore）的区分靠**轮次名文字**，不靠光晕。
    //    淡化则下在**圆**上。
    const dots = await timeline
      .locator("[data-slot=timeline-node]")
      .evaluateAll((els) =>
        els.map((el) => {
          const dot = el.querySelector('[data-slot="timeline-node-dot"]');
          return {
            current: el.getAttribute("aria-current") === "true",
            halo: dot ? getComputedStyle(dot).boxShadow !== "none" : false,
            dimmed: dot ? Number(getComputedStyle(dot).opacity) < 1 : false,
          };
        }),
      );
    expect(dots.map((d) => d.halo)).toEqual(dots.map((d) => d.current));
    expect(dots.filter((d) => d.halo)).toHaveLength(1);
    expect(dots.filter((d) => d.current)).toHaveLength(1);
    // ② 淡化 ⟺ 节点日期早于今天（含当前查看的那条，不享豁免）
    expect(dots.map((d) => d.dimmed)).toEqual(
      nodeDaySeq.map((s) => s < todaySeq),
    );
    // ③「今天」的节点日期加重（时间通道的高亮），与「打开哪条」无关；今天列不参与
    await expect(
      timeline.locator("[data-slot=timeline-node][data-highlighted=true]"),
    ).toHaveCount(nodeDaySeq.filter((s) => s === todaySeq).length);
    await expect(
      timeline.locator("[data-slot=timeline-today][data-highlighted]"),
    ).toHaveCount(0);
    await expect(
      timeline.locator("[data-slot=timeline-node][aria-current=true]"),
    ).toHaveCount(1);
    // 「今天」列：空心圆 + 轴线**上方**「今天在上、日期在下」（与事件列同一行流）
    const todayColumn = timeline.locator("[data-slot=timeline-today]");
    await expect(todayColumn.locator("[data-slot=timeline-today-dot]")).toHaveCount(1);
    await expect(todayColumn.locator("[data-slot=timeline-today-date]")).toBeVisible();
    await expect(
      todayColumn.locator("[data-slot=timeline-today-label]").getByText("今天"),
    ).toBeVisible();

    // 时间线节点视觉（用户指定方案）：轴线上的**大圆**内嵌该节点类别的图标，
    // 名称只在列宽放得下时显示（与组件内 `TIMELINE_LABEL_EXTRA_PX` 同一语义）。
    // 四条不变式（与具体数据无关）：
    // ① 每个节点都有「大圆 + 圆内图标」——图标永远在，不会「两样都空」；
    // ② 列宽足够（≥ 100px）时必须显示名称——100px 覆盖中英最长的节点名
    //    （`camera` 的 "Camera-ready"，中英两版都是这串英文，约 62px）；
    // ③ 名称不得超出列宽、也不得被截断（放不下应当整条不渲染）；
    // ④ 各列的名称槽 / 日期 / 圆必须同一水平线——名称不显示时槽位也要占位，
    //    否则该列元素会整体上移、与相邻列错位。
    const nodeAudit = await timeline
      .locator("[data-slot=timeline-node]")
      .evaluateAll((els) =>
        els.map((el) => {
          const dot = el.querySelector('[data-slot="timeline-node-dot"]');
          const label = el.querySelector('[data-slot="timeline-node-label"]');
          const top = (e: Element | null) =>
            e ? Math.round(e.getBoundingClientRect().top) : null;
          const left = (e: Element | null) =>
            e ? Math.round(e.getBoundingClientRect().left) : null;
          const h = (e: Element | null) =>
            e ? Math.round(e.getBoundingClientRect().height) : null;
          const colW = el.getBoundingClientRect().width;
          return {
            colW,
            dotW: dot ? dot.getBoundingClientRect().width : 0,
            dotHasIcon: dot
              ? dot.querySelector('[data-slot="timeline-node-icon"]') !== null
              : false,
            hasLabel: label !== null,
            labelOverflow: label
              ? label.getBoundingClientRect().width - colW
              : 0,
            // 名称是单行 `truncate`：被截断体现在 scrollWidth 上
            // （保留纵向判断：将来若名称改回多行，这条仍能抓到截断）
            labelClipped: label
              ? label.scrollHeight > label.clientHeight + 1 ||
                label.scrollWidth > label.clientWidth + 1
              : false,
            rowH: h(el),
            rowLeft: left(el),
            rowTop: top(el),
          };
        }),
      );
    expect(nodeAudit.length).toBeGreaterThan(0);
    // ① 大圆（≥ 20px，区分于旧的小圆点 10px）+ 圆内图标
    expect(nodeAudit.every((b) => b.dotW >= 20 && b.dotHasIcon)).toBe(true);
    // ② 列宽足够 → 必须显示名称
    expect(nodeAudit.every((b) => b.colW < 100 || b.hasLabel)).toBe(true);
    // ③ 名称不超出列宽、不被截断
    expect(nodeAudit.every((b) => b.labelOverflow <= 0.5)).toBe(true);
    expect(nodeAudit.every((b) => !b.labelClipped)).toBe(true);
    // ④ 竖向布局的三条不变式：各行**左缘一致**、行高统一（`h-12`）、top 严格递增。
    //    ⚠ 先确认真的取到了几何值——若选择器失效会全是 null，而 Set{null}.size 也是 1（假绿）
    expect(nodeAudit.every((b) => b.rowLeft !== null && b.rowH !== null)).toBe(true);
    expect(new Set(nodeAudit.map((b) => b.rowLeft)).size).toBe(1);
    expect(new Set(nodeAudit.map((b) => b.rowH)).size).toBe(1);
    expect(
      nodeAudit.every((b, i) => i === 0 || b.rowTop! > nodeAudit[i - 1].rowTop!),
    ).toBe(true);
    // 今天行与事件行的圆：同尺寸、**同一竖轴**（圆串在一条线上）
    const todayDotBox = (await todayColumn
      .locator("[data-slot=timeline-today-dot]")
      .boundingBox())!;
    const firstDotBox = (await timeline
      .locator("[data-slot=timeline-node-dot]")
      .first()
      .boundingBox())!;
    expect(Math.abs(todayDotBox.width - firstDotBox.width)).toBeLessThanOrEqual(1);
    expect(Math.abs(todayDotBox.x - firstDotBox.x)).toBeLessThanOrEqual(1);


    // 竖向布局的几何回归：「今天」行的圆、名称、日期**在同一行**——
    // 圆在该行**垂直居中**（上下留白相等 ≤1px），水平顺序 = 圆 → 名称 → 日期。
    const todayGeometry = await todayColumn.evaluate((el) => {
      const box = (sel: string) =>
        el.querySelector(sel)!.getBoundingClientRect();
      const row = el.querySelector("div")!.getBoundingClientRect();
      const dot = box("[data-slot=timeline-today-dot]");
      const date = box("[data-slot=timeline-today-date]");
      const label = box("[data-slot=timeline-today-label]");
      const vc = (r: DOMRect) => r.top + r.height / 2;
      return {
        dotVCentered: Math.abs(dot.top - row.top - (row.bottom - dot.bottom)) <= 1,
        labelOnSameRow: Math.abs(vc(dot) - vc(label)) <= 1,
        dateOnSameRow: Math.abs(vc(dot) - vc(date)) <= 1,
        order: dot.right <= label.left + 1 && label.right <= date.left + 1,
      };
    });
    expect(todayGeometry.dotVCentered).toBe(true);
    expect(todayGeometry.labelOnSameRow).toBe(true);
    expect(todayGeometry.dateOnSameRow).toBe(true);
    expect(todayGeometry.order).toBe(true);

    // 布局两档（响应式）：默认视口（≥1024）是**左右分栏**；缩到 <1024 应变成**上下堆叠**
    // （时间线占满内容宽）。两档都得验证——只测一档会漏掉另一半逻辑。
    const gridCols = () =>
      timeline.locator("ol").evaluate((ol) => {
        const grid = ol.closest("div.grid") as HTMLElement | null;
        return grid
          ? getComputedStyle(grid).gridTemplateColumns.split(" ").length
          : -1;
      });
    expect(await gridCols()).toBe(2);
    await page.setViewportSize({ width: 900, height: 800 });
    await page.waitForTimeout(400);
    expect(await gridCols()).toBe(1);
    // 堆叠档下时间线仍完整可用：行数不变、各行左缘一致 + top 递增
    const stacked = await timeline.locator("li").evaluateAll((els) =>
      els.map((el) => {
        const r = el.getBoundingClientRect();
        return { top: Math.round(r.top), left: Math.round(r.left) };
      }),
    );
    expect(stacked).toHaveLength(target!.conference!.nodes.length + 1);
    expect(new Set(stacked.map((s) => s.left)).size).toBe(1);
    expect(
      stacked.every((s, i) => i === 0 || s.top > stacked[i - 1].top),
    ).toBe(true);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(400);

    // 点击另一个节点 → 弹窗原地切换到那条日程（标题里的节点词随之变化）
    const title = page.locator("[data-slot=dialog-title]");
    const before = await title.innerText();
    await timeline.locator("li button").first().click();
    await expect(title).not.toHaveText(before);
  });

  test("时间线：同一天有多个节点时，光晕只给点开的那一个、标题带轮次名加以区分", async ({ page }) => {
    const code = new TOTP({ secret: totpSecret! }).generate();
    await loginWithCode(page, code);
    test.skip(!(await calendarAvailable(page)), "日历服务不可用（本地需先 docker start <radicale 容器>）");

    // 找一届「同一本地日有 ≥2 个节点」的会议（如 ADMA 2026 的 Poster / Encore 同在 9/12）
    const now = new Date();
    const fmt = (d: Date) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
        d.getDate(),
      ).padStart(2, "0")}`;
    const res = await page.request.get(
      `/api/calendar?start=${fmt(new Date(now.getFullYear(), now.getMonth(), 1))}&end=${fmt(new Date(now.getFullYear(), now.getMonth() + 7, 0))}&v=e2e-sameday`,
    );
    type Ev = {
      uid: string;
      summary: string;
      confTitle?: string;
      startUtc?: number | null;
      conference?: {
        abbr: string;
        year: number;
        nodes: { utc: number; comment?: string }[];
      };
    };
    const events = ((await res.json()) as { events?: Ev[] }).events ?? [];
    const dayKey = (utc: number) => {
      const d = new Date(utc);
      return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
    };
    const target = events.find((ev) => {
      const days = (ev.conference?.nodes ?? []).map((n) => dayKey(n.utc));
      return days.length >= 2 && new Set(days).size < days.length;
    });
    test.skip(!target, "当前日历里没有「同一天有两个及以上节点」的会议");
    const days = target!.conference!.nodes.map((n) => dayKey(n.utc));
    const dupDay = days.find((d, i) => days.indexOf(d) !== i)!;
    const sameDayCount = days.filter((d) => d === dupDay).length;
    expect(sameDayCount).toBeGreaterThan(1);

    await gotoReady(page, "/calendar");
    const confTitle = target!.confTitle ?? target!.summary;
    // 与既有用例同一条路径：点总览行即直接打开详情弹窗
    await page
      .locator("main button:not([data-slot])")
      .filter({ hasText: confTitle })
      .first()
      .click();

    const timeline = page.locator("[data-slot=appointment-timeline]");
    await expect(timeline).toBeVisible();
    // 光晕（`ring-3` 编译成 box-shadow）**只给点开的那一个**节点（用户指定）：
    // 同一天就算有多个节点，指向也必须唯一；它们的区分靠**轮次名文字**。
    const haloFlags = await timeline.locator("ol").evaluate((ol) =>
      [...ol.querySelectorAll('[data-slot="timeline-node"]')].map(
        (li) =>
          getComputedStyle(
            li.querySelector('[data-slot="timeline-node-dot"]')!,
          ).boxShadow !== "none",
      ),
    );
    expect(haloFlags.filter(Boolean)).toHaveLength(1);
    expect(sameDayCount).toBeGreaterThan(1); // 这条用例的前提：当天确有多个节点

    // 轮次名：节点备注（如 "Poster Paper" / "Encore Paper"）去掉尾部 "Paper" 后
    // 进入弹窗标题，让同日同名的多条日程可区分（与组件内 `conferenceRoundLabel` 同规则）
    const hit = target!.conference!.nodes.find(
      (n) =>
        target!.startUtc != null && Math.abs(target!.startUtc - n.utc) <= 60_000,
    );
    const raw = hit?.comment?.trim();
    const round =
      raw && raw.length <= 40 && !/[.:;,]/.test(raw)
        ? raw.replace(/\s+Paper$/i, "")
        : null;
    expect(round, "用例依赖该节点带短轮次备注（如 Poster Paper）").toBeTruthy();
    await expect(page.locator("[data-slot=dialog-title]")).toContainText(round!);

    // 时间线节点名也用轮次短标签 → 同一天的多列名称**互不相同**（不再是两列都"全文"）
    const dupDayNames = await timeline.locator("ol").evaluate((ol) => {
      const byDate = new Map<string, (string | null)[]>();
      for (const li of ol.querySelectorAll('[data-slot="timeline-node"]')) {
        const date = li.querySelector("time")?.textContent ?? "";
        const label =
          li.querySelector('[data-slot="timeline-node-label"]')?.textContent ??
          null;
        byDate.set(date, [...(byDate.get(date) ?? []), label]);
      }
      return [...byDate.entries()]
        .map(([date, labels]) => [date, labels.filter(Boolean)] as const)
        .filter(([, labels]) => labels.length > 1);
    });
    expect(dupDayNames.length, "同一天应有 ≥2 列名称可见").toBeGreaterThan(0);
    for (const [, names] of dupDayNames) {
      expect(new Set(names).size).toBe(names.length);
    }

    // 竖向行宽充裕（宽屏分栏 297px）→ 显示**完整**轮次标签，而不是剥掉流程词的短标签
    // （应为 `Main Track` 而不是 `Main`）；只有极窄视口才会降级到短标签。
    const allNames = await timeline
      .locator('[data-slot="timeline-node-label"]')
      .allTextContents();
    expect(allNames.length).toBeGreaterThan(0);
    expect(allNames).toContain("Main Track");
    expect(allNames).not.toContain("Main");
  });

  test("游客调用凭证 API 返回 401", async ({ request }) => {
    const r = await request.get("/api/calendar/credentials");
    expect(r.status()).toBe(401);
    const r2 = await request.put("/api/calendar/credentials", {
      data: { user: "hacker", password: "x" },
    });
    expect(r2.status()).toBe(401);
  });

  test("日历设置：破坏性操作走站内自绘确认弹窗（不再用原生 confirm）", async ({ page }) => {
    const code = new TOTP({ secret: totpSecret! }).generate();
    await loginWithCode(page, code);
    const caldav = caldavTestConfig();
    test.skip(!caldav, "缺少 CALDAV_URL / CALDAV_USER / CALDAV_PASSWORD（本地 .env 或 CI env）");
    if (!caldav) return;
    // 先确保有「网站内保存的凭证」，否则「清除凭证」按钮不出现
    // 用真实测试凭证（而不是故意写错密码）：否则 /api/calendar 的 401 会先在
    // 背景把页面切到错误态、卸载设置入口，测试只能赌「在 401 回来前点到设置」。
    await page.request.put("/api/calendar/credentials", {
      data: { user: caldav.user, password: caldav.password },
    });
    const nativeDialogs: string[] = [];
    page.on("dialog", (d) => void nativeDialogs.push(d.type()));

    await gotoReady(page, "/calendar");
    await page.getByRole("button", { name: "设置" }).click();
    const settings = page.locator("[data-slot=dialog-content]").first();
    await expect(settings.getByRole("heading", { name: "日历设置" })).toBeVisible();

    const clear = settings.getByRole("button", { name: "清除保存的密码" });
    await expect(clear).toBeVisible();
    await clear.click();

    // 确认弹窗叠加在设置弹窗之上，且**确实可交互**（两层模态的图层/焦点不能被遮挡）
    const confirm = page.locator('[data-slot="confirm-dialog"]');
    await expect(confirm).toBeVisible();
    await expect(confirm.locator("[data-slot=dialog-title]")).toContainText("清除");
    const hitInside = await confirm.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + 8);
      return !!hit && el.contains(hit);
    });
    expect(hitInside, "确认弹窗应位于最上层且未被设置弹窗遮挡").toBe(true);

    // 取消：弹窗关闭、设置弹窗仍在、凭证未被清除
    await confirm.getByRole("button", { name: "取消" }).click();
    await expect(confirm).toHaveCount(0);
    await expect(settings.getByRole("heading", { name: "日历设置" })).toBeVisible();
    const stillThere = await page.request.get("/api/calendar/credentials");
    expect((await stillThere.json()).configured).toBe(true);
    expect(nativeDialogs, "不应弹出原生 confirm").toEqual([]);

    // 清理：删除网站内凭证，回退环境变量（与「设置凭证」用例一致的自清理约定）
    await page.request.delete("/api/calendar/credentials");
    // 同时清掉本次 PUT 登记的同步队列文件，避免残留影响后续用例
    const fs = await import("node:fs");
    fs.rmSync(join(STANDALONE_DATA_DIR, "caldav-reset.json"), { force: true });
  });

  test("登录后可在日历页设置 CalDAV 凭证", async ({ page }) => {
    const code = new TOTP({ secret: totpSecret! }).generate();
    await loginWithCode(page, code);
    await gotoReady(page, "/calendar");

    // 工具栏有设置入口
    await page.getByRole("button", { name: "设置" }).click();
    await expect(
      page.getByRole("heading", { name: "日历设置" }),
    ).toBeVisible();

    // 填写用户名 / 密码并保存（服务器地址由部署环境决定，不在网站内配置）
    // ⚠ exact: 设置弹窗里还有「清除保存的密码」，getByRole 的 name 是子串匹配
    await page.getByLabel("用户名").fill("caladmin");
    await page.getByLabel("密码").fill("testpass123");
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await expect(page.getByText("密码已保存")).toBeVisible();

    // 状态查询：configured + 用户名 + 密码明文（站主专属接口，无泄露面）
    const r = await page.request.get("/api/calendar/credentials");
    expect(r.status()).toBe(200);
    const data = (await r.json()) as {
      configured: boolean;
      source: string;
      user: string | null;
      password: string | null;
      pending: boolean;
    };
    expect(data.configured).toBe(true);
    expect(data.source).toBe("file");
    expect(data.user).toBe("caladmin");
    expect(data.password).toBe("testpass123");
    // 保存的密码变更已登记重置队列（VPS crontab 待应用到 Radicale）
    expect(data.pending).toBe(true);

    // 凭证不合法校验：用户名缺失 → 400
    const bad = await page.request.put("/api/calendar/credentials", {
      data: { user: "", password: "x" },
    });
    expect(bad.status()).toBe(400);

    // 清理：删除网站内凭证，回退环境变量（用例自清理，保持本地数据干净）
    const del = await page.request.delete("/api/calendar/credentials");
    expect(del.status()).toBe(200);
    const after = await page.request.get("/api/calendar/credentials");
    const afterData = (await after.json()) as {
      configured: boolean;
      source: string | null;
    };
    // 文件凭证已删除（是否可用取决于服务器是否配置了环境变量）
    expect(afterData.source).not.toBe("file");
  });

  test("游客调用凭证重置 API 返回 401", async ({ request }) => {
    const r = await request.post("/api/calendar/credentials");
    expect(r.status()).toBe(401);
  });

  test("随机重置密码：生成强随机密码并登记同步队列", async ({ page }) => {
    const code = new TOTP({ secret: totpSecret! }).generate();
    await loginWithCode(page, code);

    // 先保存凭证（用户名 caladmin）
    const put = await page.request.put("/api/calendar/credentials", {
      data: { user: "caladmin", password: "oldpass123" },
    });
    expect(put.status()).toBe(200);

    // 随机重置：返回新密码（与旧密码不同、长度足够）
    const reset = await page.request.post("/api/calendar/credentials");
    expect(reset.status()).toBe(200);
    const resetData = (await reset.json()) as {
      user: string;
      password: string;
    };
    expect(resetData.user).toBe("caladmin");
    expect(resetData.password).not.toBe("oldpass123");
    expect(resetData.password.length).toBeGreaterThanOrEqual(24);

    // 网站侧凭证已更新为新密码
    const status = await page.request.get("/api/calendar/credentials");
    const statusData = (await status.json()) as {
      password: string;
      pending: boolean;
    };
    expect(statusData.password).toBe(resetData.password);
    expect(statusData.pending).toBe(true);

    // 重置队列文件已写入（VPS crontab 每分钟读取并应用到 Radicale）
    const fs = await import("node:fs");
    const queue = (() => {
      try {
        return fs.readFileSync(join(STANDALONE_DATA_DIR, "caldav-reset.json"), "utf8");
      } catch {
        return null;
      }
    })();
    expect(queue).not.toBeNull();
    const queueData = JSON.parse(queue!) as { user: string; password: string };
    expect(queueData.user).toBe("caladmin");
    expect(queueData.password).toBe(resetData.password);

    // 清理：删除网站凭证与队列文件
    await page.request.delete("/api/calendar/credentials");
    fs.rmSync(join(STANDALONE_DATA_DIR, "caldav-reset.json"), { force: true });
  });
});

/* ============================================================
 * 站内邮件（/mail）
 * 前端 UI 用例对 /api/mail/* 打桩（webmaild 后端的集成测试在 webmail/ 包内，
 * 用真实 Dovecot 容器跑）；游客守卫用例不需要打桩（代理层先 401）。
 * ============================================================ */

const MAIL_ACCOUNTS = [
  {
    id: "acc1",
    displayName: "主账号",
    email: "me@mail.example.cn",
    provider: "test",
    color: "cyan",
    folders: ["INBOX", "Sent"],
    enabled: true,
    unread: 3,
    // 本地副本数（删除账号弹窗据此说明会清掉多少；2026-10-08）
    localMessages: 128,
    // 连接字段（账号管理编辑表单回填用；GET /accounts 返回，无密码）
    imapHost: "imap.example.cn",
    imapPort: 993,
    imapSecure: true,
    smtpHost: "smtp.example.cn",
    smtpPort: 465,
    smtpSecure: true,
    username: "me@mail.example.cn",
    senderName: "",
  },
  {
    id: "acc2",
    displayName: "学校",
    email: "ysy@edu.example.cn",
    provider: "test",
    color: "violet",
    folders: ["INBOX", "Sent"],
    enabled: true,
    unread: 0,
    localMessages: 6,
    imapHost: "imap.edu.example.cn",
    imapPort: 993,
    imapSecure: true,
    smtpHost: "smtp.edu.example.cn",
    smtpPort: 465,
    smtpSecure: true,
    username: "ysy@edu.example.cn",
    senderName: "",
  },
];

function mailItem(over: Record<string, unknown>) {
  return {
    messageId: "mid:w01@test.local",
    date: "2026-09-25T02:00:00.000Z",
    subject: "面试通知",
    fromAddr: "zhang@example.com",
    fromName: "张老师",
    to: [],
    snippet: "你好，你的面试的通知时间是周五下午三点",
    size: 300,
    truncated: false,
    seen: false,
    flagged: false,
    hasAttach: false,
    copies: [{ accountId: "acc1", folder: "INBOX", uid: 1 }],
    accounts: ["acc1"],
    ...over,
  };
}

const MAIL_LIST = [
  mailItem({
    messageId: "mid:w04@test.local",
    date: "2026-09-25T05:00:00.000Z",
    subject: "Report with attachment",
    fromAddr: "boss@example.com",
    fromName: "",
    snippet: "See attached report.",
    hasAttach: true,
  }),
  mailItem({
    messageId: "mid:w03@test.local",
    date: "2026-09-25T04:00:00.000Z",
    subject: "HTML Newsletter",
    fromAddr: "newsletter@example.com",
    fromName: "",
    snippet: "HTML newsletter body",
    seen: true,
  }),
  mailItem({
    messageId: "mid:w02@test.local",
    date: "2026-09-25T03:00:00.000Z",
    subject: "Weekly Digest",
    fromAddr: "newsletter@example.com",
    fromName: "",
    snippet: "This week in research",
    flagged: true,
    copies: [{ accountId: "acc2", folder: "INBOX", uid: 2 }],
    accounts: ["acc2"],
  }),
  mailItem({
    messageId: "mid:w01@test.local",
    date: "2026-09-25T02:00:00.000Z",
    copies: [
      { accountId: "acc1", folder: "INBOX", uid: 1 },
      { accountId: "acc2", folder: "INBOX", uid: 1 },
    ],
    accounts: ["acc1", "acc2"],
  }),
  // ⚠ 收件 / 发件区分（2026-10-04）的样本：副本只在「已发送」，且放在**数组末尾**
  //   （nth(0..3) 的既有断言全部不动）；已读、无星标、属 acc1——故各筛选计数不变，
  //   只有「全部」列表总数 4 → 5。folder 用中文名，同时验证 SENT_FOLDER_NAMES 的中文项。
  mailItem({
    messageId: "mid:s01@test.local",
    date: "2026-09-25T01:00:00.000Z",
    subject: "Re: 会议纪要",
    fromAddr: "me@mail.example.cn",
    fromName: "我",
    to: [{ name: "张老师", address: "zhang@example.com" }],
    snippet: "附件是本周的会议纪要，请查收。",
    seen: true,
    copies: [{ accountId: "acc1", folder: "已发送", uid: 9 }],
    accounts: ["acc1"],
  }),
];

/**
 * 文件夹清单桩（MAIL-AGENT.md 4.15，2026-10-07）：`GET/POST /api/mail/folders` 返回它。
 * 覆盖三种情形：INBOX、带特殊用途标志的「已发送 / 垃圾邮件」（阿里云靠本地化名字推断，
 * 见 webmail/src/folders.ts）、无标志的自定义文件夹「项目」。
 */
const MAIL_FOLDERS: Record<
  string,
  { path: string; name: string; delimiter: string; specialUse: string; specialUseSource: string; selectable: boolean }[]
> = {
  acc1: [
    { path: "INBOX", name: "INBOX", delimiter: "/", specialUse: "", specialUseSource: "", selectable: true },
    { path: "已发送", name: "已发送", delimiter: "/", specialUse: "\\Sent", specialUseSource: "name", selectable: true },
    { path: "垃圾邮件", name: "垃圾邮件", delimiter: "/", specialUse: "\\Junk", specialUseSource: "name", selectable: true },
    { path: "项目", name: "项目", delimiter: "/", specialUse: "", specialUseSource: "", selectable: true },
  ],
  acc2: [
    { path: "INBOX", name: "INBOX", delimiter: "/", specialUse: "", specialUseSource: "", selectable: true },
    { path: "Sent", name: "Sent", delimiter: "/", specialUse: "\\Sent", specialUseSource: "extension", selectable: true },
  ],
};

const MAIL_DETAIL_HTML = `<p>newsletter body</p>
<h2>newsletter heading</h2>
<ul><li>first item</li><li>second item</li></ul>
<table border="1"><tbody><tr><td>cell one</td><td>cell two</td></tr></tbody></table>
<div style="background-color:#1a1a1a;color:#ffffff" data-probe="dark-band">dark band</div>
<p style="color:#333333" data-probe="dark-text">dark text without background</p>
<div style="background-color:#ffffff" data-probe="light-card">inherited text on light card <a href="https://example.com" data-probe="light-link">link</a></div>
<font color="#333333" data-probe="font-tag">font tag text without background</font>
<table><tbody><tr><td bgcolor="#ffffff" data-probe="bgcolor-cell">bgcolor cell</td></tr></tbody></table>
<!-- 版式表格：HTML 邮件几乎每张布局表都写 border="0"。它**不该**长出框线——
     2026-11-05 用户报「点了显示图片还是一堆框框」就是这条规则没排除 border="0"，
     GitHub 通知信 29 个格子全部描边、连成线框网。 -->
<table border="0" data-probe="layout-table"><tbody><tr><td data-probe="layout-cell">layout cell</td></tr></tbody></table>
<!-- 2026-11-05 生产实测的两类「固定宽度」：营销邮件常写死 736px。
     正文区只有 548~610px，不处理就整封横向滚动 / 占位图被撑成 734×734 的空框。 -->
<table width="736" data-probe="wide-table"><tbody><tr><td>fixed width table</td></tr></tbody></table>
<table width="100%" data-probe="pct-table"><tbody><tr><td>percent width table</td></tr></tbody></table>
<img src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='1' height='1'/%3E" width="736" data-remote-src="https://tracker.example.com/hero.png" data-probe="wide-img" />
<img src="https://pics.edu.cn/logo.png" />
<img src="/api/mail/message/mid%3Aw03%40test.local/attachment/0" />`;

/**
 * 邮件里的日历邀请原文（附件预览 / 加入日历用例）。
 *
 * ⚠ 故意带上 `RRULE` 与 `VALARM`：「加入日历」把原文**原样**上传（只摘 METHOD），
 *   正是为了不把这俩丢掉——所以用例必须把「它们确实传到了服务端」也锁住，
 *   否则哪天有人改成"解析重建"，测试会静默变绿（外部客户端里会议不再重复、不提醒）。
 */
const CALENDAR_INVITE_ICS = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "PRODID:-//Example Corp//Scheduler//EN",
  "METHOD:REQUEST",
  "BEGIN:VEVENT",
  "UID:invite-2026-1103@example.com",
  "DTSTART:20261103T060000Z",
  "DTEND:20261103T070000Z",
  "SUMMARY:项目评审会",
  "LOCATION:线上会议室",
  "DESCRIPTION:请提前准备材料",
  "RRULE:FREQ=WEEKLY;COUNT=3",
  "BEGIN:VALARM",
  "TRIGGER:-PT15M",
  "ACTION:DISPLAY",
  "DESCRIPTION:提醒",
  "END:VALARM",
  "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n");

/** 自动收录桩数据：通信过但未保存的地址（accounts = 出现在哪些账号的往来里，4.14） */
const KNOWN_SENDERS = [
  { name: "张老师", email: "zhang@example.com", times: 3, lastSeen: "2026-09-25T02:00:00.000Z", accounts: ["acc1"] },
  { name: "", email: "bob@example.com", times: 1, lastSeen: "2026-09-20T02:00:00.000Z", accounts: ["acc2"] },
];

/** 按 path 分发 /api/mail/** 的桩；写操作（flags/send/delete/contacts/accounts/whitelist）记录请求体供断言 */
const SENT_FOLDERS = new Set(["sent", "sent items", "sent messages", "已发送邮件", "已发送"]);
/**
 * 垃圾文件夹名（与服务端 `webmail/src/write.ts` 的 `JUNK_FOLDER_NAMES` 同一份名单）。
 * 详情桩据此判定「这封有没有可承载已读状态的副本」——详情页没有视图上下文，服务端按
 * 「收件箱优先、否则垃圾副本」兜底（`readCopiesOf` ③，2026-10-10 第九轮）。
 */
const JUNK_FOLDERS = new Set(["junk", "junk e-mail", "spam", "bulk mail", "垃圾邮件", "垃圾箱"]);

function stubMailApi(
  page: Page,
  calls: {
    flags: unknown[];
    send: unknown[];
    delete: unknown[];
    contacts?: unknown[];
    accounts?: unknown[];
    whitelist?: unknown[];
    drafts?: unknown[];
    /** 文件夹预览探测（POST /folders）与移动（POST /move）的请求体 */
    folders?: unknown[];
    /** `GET /folders` 的 account 参数（清单必须**按账号**探测，见「不串用上一个账号的清单」用例） */
    folderQueries?: string[];
    /** `GET /messages` 的查询串（草稿箱用例：停在草稿箱时不该继续拉邮件列表） */
    listQueries?: string[];
    /** `GET /drafts` 的查询串（区分"读缓存 / 刷新 / 按归属键找"三种读法） */
    draftQueries?: string[];
    /** `GET /drafts` 返回该状态码（验证「读失败 ≠ 暂无草稿」的错误态） */
    draftsError?: number;
    /** 草稿桩的实时引用（用例可塞服务器草稿） */
    draftStore?: Record<string, unknown>[];
    move?: unknown[];
    /** `POST /unmove`（撤销标为垃圾）的请求体 */
    unmove?: unknown[];
    /**
     * 这些消息的详情返回「图片 + 纯文本 + ics 邀请」三件附件的样张（附件预览与
     * 加入日历用例用）。附件字节按序号在这一支里单独给（见 `/attachment/` 分支）。
     */
    attachmentDemoIds?: string[];
    /** 按需取原文（POST /message/:id/source）的调用记录 */
    source?: unknown[];
    /** 这些消息的详情按「只入库索引」（truncated）返回：正文/附件为空（4.15 的按需取原文） */
    truncatedIds?: string[];
    /**
     * 这些消息的详情按**精简原文**返回（2026-10-08 附件门控）：正文可读、附件标成
     * deferred（点了才去取）。与 truncatedIds 的区别正是「正文有没有」。
     */
    partialIds?: string[];
    /** 详情请求返回该状态码 + `{error:"webmaild_unreachable"}`（验证内部错误码不回显） */
    detailError?: number;
    /**
     * 列表（`GET /messages`）返回该状态码（2026-10-10 第十二轮）：401 → `unauthorized`
     * （会话过期），其余 → `webmaild_unreachable`。**实时读取**，用例可在页面加载完之后
     * 改它来模拟「中途挂掉」。
     */
    listError?: number;
    /** 账号内存桩的实时引用（用例可改写 unread 等字段模拟新邮件 / 新账号） */
    accountStore?: Record<string, unknown>[];
    /**
     * 「上次收到新邮件」信号（/health 的 lastNewMail）的可控引用：
     * 新邮件提醒器只认它前进（未读总数上升不弹——「标为未读」也是上升，是假信号）
     */
    healthStore?: { lastNewMail: string; lastSync: string };
    /** 「垃圾」tab 用例：acc1 的「垃圾邮件」是否已在同步白名单里（GET /folders 的 synced） */
    junkSynced?: boolean;
    /** 「垃圾」tab 用例：带 folder 参数的列表请求返回一封落在「垃圾邮件」里的桩邮件 */
    junkFolderItems?: boolean;
    /** 「垃圾」tab 用例：让那封桩邮件同时有 INBOX 与垃圾副本（验证「移出垃圾」走 purge） */
    junkDualCopy?: boolean;
    /** 列表桩的实时引用（用例可往里追加，验证「历史回填期间列表自动刷新」，2026-10-08） */
    listStore?: unknown[];
    /**
     * `POST /send` 成功后把 `draftId` 对应的草稿从草稿桩里删掉（2026-10-17）。
     * 默认为 false：部分用例发完信还要回到同一封草稿继续验证（「显示名只作用于本封」）。
     * 真实的 webmaild 一定会删；草稿箱「发走后不留行」的用例显式打开它。
     */
    deleteDraftOnSend?: boolean;
    /** `POST /mark-all-read` 的请求体（验证「全部标为已读」的作用域跟着 tab 走，第九轮） */
    markAllRead?: unknown[];
    /**
     * 列表分页（2026-10-09）：设了就按此页大小切片并给出游标（游标 = 数字偏移量），
     * 让「无限滚动自动续页 + 加载更多按钮」在 E2E 里真的能跑——此前恒 `next: null`，
     * 那枚按钮与哨兵**没有任何用例覆盖**，自动续页坏掉时全绿（2026-10-09 实测确曾如此）。
     */
    pageSize?: number;
    /** 列表响应延迟（毫秒）：让 `loadingMore` 的中间态可观测（按钮盒子稳定性断言用） */
    listDelayMs?: number;
    /**
     * `POST /sync` 的人为延迟（毫秒）：用来锁「移出垃圾 / 撤销是**零等待**的」——
     * 桩不慢的话，「等完同步再刷新」与「立刻刷新」两种写法在测试里看不出区别。
     */
    syncDelayMs?: number;
    /**
     * 「全选」范围数字（`GET /messages/count`）的覆盖值（2026-10-11）。
     * 不设时桩返回**上一次列表响应经过同样筛选后的条数**——真实服务端就是按同一套
     * 筛选现算的；用例设一个更大的数就是模拟「匹配的比加载出来的多」。
     */
    matchCount?: number;
    /** 桩内部用：最近一次 `/messages` 筛选后的条数（供上面的计数桩复用） */
    listCount?: number;
  },
  // 状态条（5.5）的健康端点覆盖：默认全部健康；传 {status, body} 模拟告警/不可达
  health?: { mailagentd?: { status: number; body: unknown }; webmail?: { status: number; body: unknown } },
) {
  // 通讯录内存桩：POST/PATCH/DELETE 真实改这个数组，GET 反映最新状态。
  // ⚠ 预置一条「自己地址」的联系人：复现「账号重复」场景——它必须被界面过滤掉
  // （只出现在「我的账号」里，不再重复出现在联系人列表），保存自己的地址也会被拦下。
  let contactSeq = 0;
  const contactStore: { id: string; name: string; email: string; note: string }[] = [
    { id: "c-own", name: "Agent 信箱", email: "agent@mail.example.cn", note: "" },
  ];
  // 账号内存桩：POST/DELETE 真实增删，GET 反映最新状态（账号管理弹窗用）
  const accountStore: Record<string, unknown>[] = MAIL_ACCOUNTS.map((a) => ({ ...a }));
  calls.accountStore = accountStore;
  // 列表桩：默认是 MAIL_LIST 本身（不变）；用例要模拟「后台又抓进来一批」时
  // 把它换成自己的数组（见「历史回填」用例）
  calls.listStore = MAIL_LIST;
  // 「上次收到新邮件」桩（2026-10-06）：/health 的 lastNewMail。**默认固定值**（历次
  // 轮询不前进 → 不误报）；用例要模拟新邮件时改这个对象再触发 visibilitychange。
  // ⚠ 曾用「请求时刻」作值：每个轮询周期都会「前进」，提醒器会每拍弹一条假提醒。
  // ⚠ **lastSync 同理（2026-10-16）**：它现在是「服务端跑完一轮同步」的信号
  //   （`mail:synced` → 左栏列表兜底重取，见 new-mail-notifier.tsx）。以前这里也写
  //   `new Date().toISOString()`（每请求都前进）—— 那样每条用例的列表都会每 10 秒
  //   被兜底重取一次，乐观 UI 用例会被拉回桩里的旧值。所以同样是**注册时刻的固定值**。
  const healthStore = { lastNewMail: "2026-01-01T00:00:00.000Z", lastSync: new Date().toISOString() };
  calls.healthStore = healthStore;
  // 草稿内存桩（2026-10-06）：POST/PUT/DELETE 真实改数组，GET 反映最新状态
  let draftSeq = 0;
  const draftStore: Record<string, unknown>[] = [];
  // 草稿桩的实时引用（用例可塞"别的客户端写的"服务器草稿：contentLoaded=false / 很早的日期）
  calls.draftStore = draftStore;
  // 远程图片白名单内存桩（4.4）：PUT 全量替换，GET 反映最新状态
  let domainStore = ["edu.cn"];
  return page.route("**/api/mail/**", async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname.replace(/^\/api\/mail/, "");
    const json = (body: unknown) =>
      route.fulfill({ contentType: "application/json", body: JSON.stringify(body) });

    if (path === "/accounts" && route.request().method() === "POST") {
      const body = route.request().postDataJSON() as { displayName?: string; email?: string; color?: string };
      calls.accounts?.push({ method: "POST", body });
      if (!body?.email?.includes("@")) {
        return route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "邮箱地址非法" }) });
      }
      const created = {
        id: body.email!.split("@")[0]!,
        displayName: body.displayName ?? "",
        email: body.email!,
        provider: "test",
        // 颜色随请求落桩（与 webmail 一致：不传时才由服务端避让分配）
        color: body.color ?? "cyan",
        folders: ["INBOX"],
        enabled: true,
        unread: 0,
      };
      accountStore.push(created);
      return route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify(created) });
    }
    if (path === "/accounts") return json(accountStore);
    const accountMatch = path.match(/^\/accounts\/([^/]+)$/);
    if (accountMatch && route.request().method() === "DELETE") {
      calls.accounts?.push({ method: "DELETE", id: accountMatch[1] });
      const idx = accountStore.findIndex((a) => a.id === accountMatch[1]);
      if (idx < 0) return route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "账号不存在" }) });
      accountStore.splice(idx, 1);
      return json({ ok: true });
    }
    // 修改账号（2026-10-06）：字段合并后落桩，返回更新后的摘要
    if (accountMatch && route.request().method() === "PUT") {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      calls.accounts?.push({ method: "PUT", id: accountMatch[1], body });
      const idx = accountStore.findIndex((a) => a.id === accountMatch[1]);
      if (idx < 0) return route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "账号不存在" }) });
      accountStore[idx] = { ...accountStore[idx], ...body };
      return json(accountStore[idx]);
    }
    // ---- 草稿（2026-10-06）：写信页自动保存 / 草稿箱 ----
    if (path === "/drafts" && route.request().method() === "GET") {
      // 2026-10-10 草稿改为"服务商草稿文件夹 = 唯一事实源"之后，这个端点有三种读法：
      // ① 纯缓存（写信页找回）；② `?refresh=1`（草稿箱打开时去服务端对一遍）；
      // ③ `?kind=&kindRef=`（写信页只问它关心的那一封）。桩对三者都返回 items，
      // 但把查询串记下来，供"写信页不再拉整箱"的断言用。
      calls.draftQueries?.push(url.search);
      if (calls.draftsError) {
        return route.fulfill({
          status: calls.draftsError,
          contentType: "application/json",
          body: JSON.stringify({ error: "webmaild_unreachable" }),
        });
      }
      const kind = url.searchParams.get("kind");
      const kindRef = url.searchParams.get("kindRef");
      let items = draftStore;
      if (kind) items = items.filter((d) => (d as { kind?: string }).kind === kind);
      if (kindRef !== null) items = items.filter((d) => ((d as { kindRef?: string }).kindRef ?? "") === kindRef);
      return json({ items, errors: [] });
    }
    if (path === "/drafts" && route.request().method() === "POST") {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      calls.drafts?.push({ method: "POST", body });
      const now = new Date().toISOString();
      const draft = {
        id: `draft-${++draftSeq}`,
        kind: (body.kind as string) ?? "new",
        kindRef: (body.kindRef as string) ?? "",
        accountId: (body.accountId as string) ?? "",
        // 临时发件人姓名（2026-10-16）：随草稿存——写一半离开再回来，署名还在
        fromName: (body.fromName as string) ?? "",
        to: (body.to as string) ?? "",
        cc: (body.cc as string) ?? "",
        bcc: (body.bcc as string) ?? "",
        subject: (body.subject as string) ?? "",
        body: (body.body as string) ?? "",
        readReceipt: body.readReceipt === true,
        inReplyTo: (body.inReplyTo as string) ?? "",
        references: (body.references as string[]) ?? [],
        createdAt: now,
        updatedAt: now,
        // 站内刚写的草稿：内容就在本地（不像"从服务器读来的那种"还没解析）
        contentLoaded: true,
        attachments: [],
      };
      draftStore.unshift(draft);
      return route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify(draft) });
    }
    const draftMatch = path.match(/^\/drafts\/([^/]+)$/);
    if (draftMatch && route.request().method() === "GET") {
      calls.drafts?.push({ method: "GET", id: draftMatch[1] });
      const hit = draftStore.find((d) => (d as { id?: string }).id === draftMatch[1]);
      if (!hit) return route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "草稿不存在" }) });
      return json(hit);
    }
    if (draftMatch && route.request().method() === "PUT") {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      calls.drafts?.push({ method: "PUT", id: draftMatch[1], body });
      const idx = draftStore.findIndex((d) => d.id === draftMatch[1]);
      if (idx < 0) return route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "草稿不存在" }) });
      draftStore[idx] = { ...draftStore[idx], ...body, updatedAt: new Date().toISOString() };
      return json(draftStore[idx]);
    }
    if (draftMatch && route.request().method() === "DELETE") {
      calls.drafts?.push({ method: "DELETE", id: draftMatch[1] });
      const idx = draftStore.findIndex((d) => d.id === draftMatch[1]);
      if (idx >= 0) draftStore.splice(idx, 1);
      return json({ ok: true });
    }
    // 远程图片白名单（4.4）：GET 返回当前列表，PUT 全量替换归一化后落盘；
    // 「bad-domain.invalid」触发 500，覆盖保存失败分支（toast + 本地态不变）
    if (path === "/remote-image-domains" && route.request().method() === "GET") {
      return json({ domains: domainStore });
    }
    if (path === "/remote-image-domains" && route.request().method() === "PUT") {
      const body = route.request().postDataJSON() as { domains?: string[] };
      calls.whitelist?.push(body);
      const next = (body.domains ?? []).map((d) => String(d).trim().toLowerCase()).filter(Boolean);
      if (next.includes("bad-domain.invalid")) {
        return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "mock: 写入失败" }) });
      }
      domainStore = next;
      return json({ domains: domainStore });
    }
    // 健康端点（5.5）：状态条每 2 秒轮询这两个；默认全部健康
    // lastNewMail = 上次抓进新邮件的时刻：acc1 用可控桩（见 healthStore，提醒器只认它前进）、acc2 从未收到（null）
    // lastSync = 同步轮次心跳：同样走 healthStore（固定值，只有用例主动推进时才前进）
    // ⚠ 账号列表取自 `accountStore`（真后端就是这样）：**刚添加的账号 `lastSync` 为 null**
    //   =「首轮同步还没跑完」——底栏据此显示「正在首次同步邮件…」（2026-10-08 用例用）
    if (path === "/health") {
      const body = health?.webmail?.body ?? {
        ok: true,
        accounts: accountStore.map((a) => ({
          id: a.id as string,
          enabled: true,
          lastSync: MAIL_ACCOUNTS.some((m) => m.id === a.id) ? healthStore.lastSync : null,
          lastError: null,
          lastNewMail: a.id === "acc1" ? healthStore.lastNewMail : null,
        })),
      };
      return route.fulfill({ status: health?.webmail?.status ?? 200, contentType: "application/json", body: JSON.stringify(body) });
    }
    if (path === "/agent/health") {
      const now = new Date().toISOString();
      const body = health?.mailagentd?.body ?? {
        ok: true,
        threshold: 3,
        accounts: [
          { id: "agent", displayName: "Agent 信箱", email: "agent@mail.example.cn", lastOk: now, failures: 0, lastError: null, connected: true, alert: false },
        ],
      };
      return route.fulfill({ status: health?.mailagentd?.status ?? 200, contentType: "application/json", body: JSON.stringify(body) });
    }
    if (path === "/folders" && route.request().method() === "GET") {
      const account = url.searchParams.get("account") ?? "";
      calls.folderQueries?.push(account);
      return json({
        folders: MAIL_FOLDERS[account] ?? [],
        suggested: ["INBOX", "已发送", "垃圾邮件"],
        // acc1 的「垃圾邮件」默认**不在**白名单里（`junkSynced` 打开它，见「垃圾」tab 用例）
        synced: calls.junkSynced ? ["INBOX", "垃圾邮件"] : ["INBOX"],
      });
    }
    if (path === "/folders" && route.request().method() === "POST") {
      calls.folders?.push(route.request().postDataJSON());
      return json({ folders: MAIL_FOLDERS.acc1, suggested: ["INBOX", "已发送", "垃圾邮件"] });
    }
    if (path === "/move") {
      const body = route.request().postDataJSON() as { copies?: unknown[] };
      calls.move?.push(body);
      // 服务端契约（2026-10-07）：`to` 可以是**特殊用途记号**（`\Junk`），由 webmaild 在
      // 该账号上探测真实文件夹；`affected` = 真正搬动的副本数、`skipped` = 目标不存在的
      // 账号。前端按这两个数决定提示与跳转（0 且无 skipped = 本来就在目标里）。
      return json({ affected: body.copies?.length ?? 0, skipped: [] });
    }
    if (path === "/unmove") {
      const body = route.request().postDataJSON() as { messageId?: string; targets?: unknown[] };
      calls.unmove?.push(body);
      // 服务端契约（2026-10-10）：MOVE 之后垃圾夹里那份的 UID 已经变了，故由服务端
      // 按 `SEARCH HEADER Message-ID` 现场定位再搬回原文件夹。
      // restored = 真正搬回去的账号数；skipped = 定不到位的账号。
      return json({ restored: body.targets?.length ?? 0, skipped: [] });
    }
    if (path === "/sync") {
      // ⚠ 可选的人为延迟（见 calls.syncDelayMs）：让「零等待」这条契约可测——
      //   若实现里写成 `await sync` 再刷新，这个用例会超时红。
      if (calls.syncDelayMs) {
        await new Promise((r) => setTimeout(r, calls.syncDelayMs));
      }
      return json({ results: [], errors: [] });
    }
    /**
     * 「全选」的范围数字（2026-10-11）：与 `/messages` 同一套筛选参数。
     * 桩给「上一次列表筛选后的条数」，用例可用 `calls.matchCount` 覆盖成更大的值，
     * 模拟「匹配的比已加载的多」（真实场景就是如此——列表一页只给 50 封）。
     */
    if (path === "/messages/count") {
      return json({
        count: calls.matchCount ?? calls.listCount ?? (calls.listStore as unknown[]).length,
      });
    }
    if (path === "/messages") {
      calls.listQueries?.push(url.search);
      /**
       * 列表读取失败（2026-10-10 第十二轮）：按状态码返回代理层的错误体。
       * 401 → `unauthorized`（会话过期，文案必须说「重新登录」）；其余 → 服务不可达。
       * ⚠ 用 `calls.listError` 读实时值（不是闭包快照）——「中途挂掉」用例要在页面
       *   已经加载完列表之后把它改掉，再点刷新。
       */
      if (calls.listError) {
        return route.fulfill({
          status: calls.listError,
          contentType: "application/json",
          body: JSON.stringify({
            error: calls.listError === 401 ? "unauthorized" : "webmaild_unreachable",
          }),
        });
      }
      const account = url.searchParams.get("account");
      const q = url.searchParams.get("q");
      const filter = url.searchParams.get("filter");
      const direction = url.searchParams.get("direction");
      // 文件夹筛选（4.15）：`folder=<账号id>|<路径>`，**可给多个**（并集，2026-10-08 起；
      // 每个参数自带账号）——与服务端 parseFolderParams / SQL 同口径。「垃圾」tab 用它一次
      // 筛出各账号的垃圾文件夹。
      const folderParams = url.searchParams.getAll("folder").map((v) => {
        const sep = v.indexOf("|");
        return sep <= 0 ? { account: "", path: v } : { account: v.slice(0, sep), path: v.slice(sep + 1) };
      });
      /** 这封有没有落在本次 `folder` 参数范围内（服务端 folderClause 的同口径） */
      const inReadScope = (m: (typeof MAIL_LIST)[number]) =>
        m.copies.some((c) =>
          folderParams.some((f) => c.folder === f.path && (!f.account || c.accountId === f.account)),
        );
      /**
       * `hasReadState`：与服务端同口径（2026-10-10 第九轮用户定稿「对齐协议」）——
       * **收件箱副本优先**，没有收件箱副本时才认本次查询的文件夹范围（「垃圾」tab 的垃圾
       * 副本）；发件 / 归档 / 回收站既不是收件箱、也不在范围内 → 不给「标为已读/未读」。
       * ⚠ 「垃圾 tab 直给一封」那条分支也要过这道映射（漏过一次：垃圾行的悬浮条因此多出
       *   或少掉一枚「标为已读」——两轮反向验证都是这样红的）。
       */
      const withReadState = (list: typeof MAIL_LIST) =>
        list.map((m) => ({
          ...m,
          hasReadState: m.copies.some((c) => c.folder.toUpperCase() === "INBOX") || inReadScope(m),
        }));
      // 列表桩的实时引用（用例追加条目 = 后台又抓进来一批）
      let items = withReadState((calls.listStore as typeof MAIL_LIST | undefined) ?? MAIL_LIST);
      if (account) items = items.filter((m) => m.accounts.includes(account));
      if (folderParams.length && calls.junkFolderItems) {
        // 「垃圾」tab 的桩：带 folder 参数的请求直接给这封（真实服务端会按副本路径匹配）。
        // ⚠ 不早退：下面的状态筛选（未读 / 星标）与方向筛选必须照样生效——否则
        //   「垃圾 tab 就地筛未读」这条契约在桩上恒真，等于没测。
        items = withReadState([
          mailItem({
            messageId: "mid:junk1@test.local",
            date: "2026-09-25T06:00:00.000Z",
            subject: "中奖通知",
            fromAddr: "spam@example.net",
            snippet: "恭喜您中奖",
            copies: calls.junkDualCopy
              ? [
                  { accountId: "acc1", folder: "INBOX", uid: 41 },
                  { accountId: "acc1", folder: "垃圾邮件", uid: 42 },
                ]
              : [{ accountId: "acc1", folder: "垃圾邮件", uid: 42 }],
          }),
        ]);
      } else if (folderParams.length) {
        items = items.filter(inReadScope);
      }
      if (q) items = items.filter((m) => m.subject.includes(q) || m.snippet.includes(q));
      // 状态筛选（4.2）：与服务端 filter 参数同口径（2026-10-04 起支持逗号多值取交集）
      // ⚠ 「未读」= 存在一份**未读的、承载已读状态的副本**（第九轮）：不给 `folder` 时
      //   = 收件箱未读（第六轮定稿的「全站一个数」，不是「任一副本无 \Seen」——后者会把
      //   垃圾箱里的未读算进来，用户报障过「开关写 2、点开列出 7 封」）；给了 `folder`
      //   （「垃圾」tab）时 = 收件箱优先、否则该范围内的副本。服务端口径在
      //   webmail/test/folders.test.ts 锁定，这里让桩跟着同口径，
      //   好让「开关数字 == 列出条数」这条契约在 E2E 里成立。
      const filters = new Set((filter ?? "").split(",").filter(Boolean));
      if (filters.has("unseen"))
        items = items.filter((m) => {
          if (m.seen) return false;
          const inbox = m.copies.filter(
            (c) => c.folder.toUpperCase() === "INBOX" && (!account || c.accountId === account),
          );
          return inbox.length > 0 || (folderParams.length > 0 && inReadScope(m));
        });
      if (filters.has("flagged")) items = items.filter((m) => m.flagged);
      // 方向筛选（4.9）：与服务端 direction 参数同口径，与状态互相独立可叠加
      //（判定与 lib/mail/kind.ts 的 isSentItem 一致：副本全在「已发送」类文件夹）
      if (direction === "received")
        items = items.filter((m) => m.copies.some((c) => c.folder.toUpperCase() === "INBOX"));
      if (direction === "sent")
        items = items.filter((m) => m.copies.every((c) => SENT_FOLDERS.has(c.folder.trim().toLowerCase())));
      // 记下这次筛选后的条数：`GET /messages/count` 的桩据此给「全部匹配」的数字
      // （真实服务端是按同一套筛选现算的；桩的列表本来就是"全部"，故两者相等）
      calls.listCount = items.length;
      // 分页桩（2026-10-09）：游标 = 「从第几条开始」的数字偏移（真实服务端是 IMAP 游标，
      // 这里只要契约形状对得上：`next` 非空 ⟹ 带上 `before=<next>` 能续下一页）
      const reply = async () => {
        if (calls.listDelayMs) await new Promise((r) => setTimeout(r, calls.listDelayMs));
        if (typeof calls.pageSize === "number") {
          const start = Number(url.searchParams.get("before") ?? 0) || 0;
          const slice = items.slice(start, start + calls.pageSize);
          const nextStart = start + calls.pageSize;
          return json({ items: slice, next: nextStart < items.length ? String(nextStart) : null });
        }
        return json({ items, next: null });
      };
      return reply();
    }
    if (path === "/mark-all-read") {
      // 「全部标为已读」的作用域（`folders`）在请求体里，用例据此核对它跟着 tab 走
      calls.markAllRead?.push(route.request().postDataJSON());
      return json({ updated: 0, messages: 0, skipped: [] });
    }
    if (path === "/flags") {
      calls.flags.push(route.request().postDataJSON());
      return json({ updated: 2 });
    }
    if (path === "/send") {
      const body = route.request().postDataJSON() as { draftId?: string };
      calls.send.push(body);
      // 真实服务端契约：`draftId` 给了就删掉那封草稿（幂等）——草稿箱要靠它变空。
      // ⚠ 只有显式开启的用例才删：有些用例还靠同一封草稿验「署名随草稿保存」。
      if (body?.draftId && calls.deleteDraftOnSend) {
        const idx = draftStore.findIndex((d) => d.id === body.draftId);
        if (idx >= 0) draftStore.splice(idx, 1);
      }
      return json({ messageId: "<new@local>", sentFolder: "Sent" });
    }
    if (path === "/delete") {
      calls.delete.push(route.request().postDataJSON());
      return json({ affected: 2 });
    }
    // 原始邮件（2026-10-07）：详情桩带 headers；truncated 由 calls/桩按需覆盖
    if (path.endsWith("/source") && route.request().method() === "POST") {
      calls.source?.push(path);
      return json({ fetched: true, size: 1234 });
    }
    if (path.endsWith("/source")) {
      return route.fulfill({
        contentType: "application/octet-stream",
        headers: { "content-disposition": 'attachment; filename="w04.eml"' },
        body: "Subject: raw\r\n\r\nbody\r\n",
      });
    }
    // 会话端点（4.7）：必须在 /message/:id 分发之前匹配，否则会被详情桩吞掉
    if (path.startsWith("/message/") && path.endsWith("/thread")) {
      if (path.includes("w03")) {
        return json({
          current: "mid:w03@test.local",
          items: [
            mailItem({
              messageId: "mid:w02@test.local",
              date: "2026-09-25T03:00:00.000Z",
              subject: "Weekly Digest",
              fromAddr: "newsletter@example.com",
              fromName: "",
              snippet: "This week in research",
              seen: true,
            }),
            mailItem({
              messageId: "mid:w03@test.local",
              date: "2026-09-25T04:00:00.000Z",
              subject: "HTML Newsletter",
              fromAddr: "newsletter@example.com",
              fromName: "",
              snippet: "HTML newsletter body",
            }),
          ],
        });
      }
      return json({ current: "mid:w01@test.local", items: [mailItem({})] });
    }
    // mailagentd 的只读视图：agent 信箱（通讯录「我的账号」用，4.10）
    if (path === "/agent/accounts") {
      return json({
        items: [
          {
            id: "agent",
            displayName: "Agent",
            email: "agent@mail.example.cn",
            isAgent: true,
            enabled: true,
          },
        ],
      });
    }
    // agent 只读页（/mail/agent）挂载即拉取 timeline / pending-sends 等端点。
    // ⚠ 必须返回「空结构」而不是落到末尾的 `{error}` 兜底：那个兜底是 **200 状态**，
    //   页面按 `res.ok` 判断后会去解构 `data.items`（undefined）→ 客户端崩溃整页白屏
    //   （容器宽度用例访问该页时实测到「Application error」）。
    //   真实环境端点是 502/503 时页面走 `!res.ok` 的错误分支，不存在这个问题。
    if (path.startsWith("/agent/")) {
      return json({ items: [], next: null });
    }
    // 附件字节：转发用例要把原附件装回写信页。⚠ 必须在 /message/ 详情分发之前，
    // 否则 /message/:id/attachment/:i 会被详情桩当成详情请求吞掉。
    if (path.includes("/attachment/")) {
      const idx = Number(path.split("/attachment/")[1]);
      // 附件预览 / 日历邀请用例的样张（消息 id 里带 attach1）：按序号给不同 MIME，
      // 其余路径一字不改（转发用例仍拿它那份 PDF 字节）
      if (path.includes("attach1")) {
        if (idx === 0) {
          return route.fulfill({
            status: 200,
            contentType: "image/png",
            // 1×1 透明 PNG：只要能被 <img> 解出来即可，不参与任何像素断言
            body: Buffer.from(
              "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
              "base64",
            ),
          });
        }
        if (idx === 1) {
          return route.fulfill({
            status: 200,
            contentType: "text/plain; charset=utf-8",
            body: Buffer.from("纪要要点：\n1. 预算\n2. 排期\n"),
          });
        }
        return route.fulfill({
          status: 200,
          contentType: "text/calendar; charset=utf-8",
          body: Buffer.from(CALENDAR_INVITE_ICS),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: "application/octet-stream",
        body: Buffer.from("%PDF-1.4 forwarded attachment"),
      });
    }
    if (path.startsWith("/message/")) {
      /**
       * 详情桩统一出口：补 `hasReadState`（与服务端同口径）——详情页工具栏据此隐藏
       * 「标为已读/未读」。第九轮起 = **收件箱副本优先、否则垃圾副本**（详情没有视图上下文，
       * 按"这封信唯一可能承载已读状态的地方"兜底）：垃圾邮件在站内打开时也能标已读。
       */
      const detailJson = (obj: Record<string, unknown>) => {
        const copies = (obj.copies ?? []) as { folder: string }[];
        return json({
          ...obj,
          hasReadState:
            copies.some((c) => c.folder.toUpperCase() === "INBOX") ||
            copies.some((c) => JUNK_FOLDERS.has(c.folder.trim().toLowerCase())),
        });
      };
      // 详情加载失败：代理层给的内部错误码（webmaild_unreachable）——UI 必须换成友好文案
      if (calls.detailError && !path.endsWith("/thread") && !path.endsWith("/source")) {
        return route.fulfill({
          status: calls.detailError,
          contentType: "application/json",
          body: JSON.stringify({ error: "webmaild_unreachable" }),
        });
      }
      // 带附件的样张（附件预览 / 加入日历用例）：图片 + 纯文本 + ics 邀请
      const demoHit = (calls.attachmentDemoIds ?? []).find(
        (id) => path.includes(encodeURIComponent(id)) || path.includes(id),
      );
      if (demoHit && !path.endsWith("/thread") && !path.endsWith("/source")) {
        return detailJson({
          ...mailItem({
            messageId: demoHit,
            subject: "带附件的样张",
            fromAddr: "attach@example.com",
            snippet: "见附件",
            copies: [{ accountId: "acc1", folder: "INBOX", uid: 7 }],
            accounts: ["acc1"],
          }),
          truncated: false,
          text: "见附件。",
          html: "",
          cc: [],
          refs: [],
          remoteBlocked: 0,
          headers: [],
          attachments: [
            { index: 0, filename: "photo.png", contentType: "image/png", size: 2048, cid: null, inline: false, deferred: false },
            { index: 1, filename: "notes.txt", contentType: "text/plain", size: 30, cid: null, inline: false, deferred: false },
            { index: 2, filename: "invite.ics", contentType: "text/calendar", size: 300, cid: null, inline: false, deferred: false },
          ],
        });
      }
      // 精简原文（附件门控）：正文在、附件 delayed（2026-10-08）
      const partialHit = (calls.partialIds ?? []).find(
        (id) => path.includes(encodeURIComponent(id)) || path.includes(id),
      );
      if (partialHit && !path.endsWith("/thread") && !path.endsWith("/source")) {
        return detailJson({
          ...mailItem({
            messageId: partialHit,
            subject: "带大附件的简报",
            fromAddr: "news@example.com",
            snippet: "本周要闻",
            copies: [{ accountId: "acc1", folder: "INBOX", uid: 9 }],
            accounts: ["acc1"],
          }),
          truncated: true,
          partial: true,
          text: "本周要闻：正文照常可读。",
          html: "<p>本周要闻：正文照常可读。</p>",
          cc: [],
          refs: [],
          remoteBlocked: 0,
          headers: [],
          attachments: [
            { index: 0, filename: "logo.png", contentType: "image/png", size: 2048, cid: "logo@x", inline: true, deferred: false },
            { index: 1, filename: "report.pdf", contentType: "application/pdf", size: 3145728, cid: null, inline: false, deferred: true },
          ],
        });
      }
      // 超大邮件（truncated）：只入库索引 → 正文/附件为空（详情页应给出提示与补取入口）
      const truncatedHit = (calls.truncatedIds ?? []).find((id) => path.includes(encodeURIComponent(id)) || path.includes(id));
      if (truncatedHit && !path.endsWith("/thread") && !path.endsWith("/source")) {
        return detailJson({
          ...mailItem({
            messageId: truncatedHit,
            subject: "大附件邮件",
            fromAddr: "big@example.com",
            copies: [{ accountId: "acc2", folder: "INBOX", uid: 2 }],
            accounts: ["acc2"],
          }),
          truncated: true,
          snippet: "",
          text: "",
          html: "",
          attachments: [],
          cc: [],
          refs: [],
          headers: [
            { key: "From", line: "From: big@example.com" },
            { key: "Subject", line: "Subject: 大附件邮件" },
          ],
        });
      }
      // 按请求的消息 id 分发：w02 只在 acc2 有一份（默认发件人跟着走）、w01 是多副本
      //（删除用例）、s01 是发件样本（「收件 / 发件区分」用例打开它，副本只在「已发送」），
      // 其余返回 w03 详情
      if (path.includes("w02")) {
        return detailJson(
          mailItem({
            messageId: "mid:w02@test.local",
            subject: "Weekly Digest",
            fromAddr: "newsletter@example.com",
            fromName: "",
            snippet: "This week in research",
            flagged: true,
            copies: [{ accountId: "acc2", folder: "INBOX", uid: 2 }],
            accounts: ["acc2"],
            to: [{ name: "", address: "ysy@edu.example.cn" }],
            cc: [],
            text: "This week in research",
            html: "",
            remoteBlocked: 0,
            attachments: [],
          }),
        );
      }
      if (path.includes("s01")) {
        return detailJson(
          mailItem({
            messageId: "mid:s01@test.local",
            date: "2026-09-25T01:00:00.000Z",
            subject: "Re: 会议纪要",
            fromAddr: "me@mail.example.cn",
            fromName: "我",
            snippet: "附件是本周的会议纪要，请查收。",
            seen: true,
            copies: [{ accountId: "acc1", folder: "已发送", uid: 9 }],
            accounts: ["acc1"],
            to: [{ name: "张老师", address: "zhang@example.com" }],
            cc: [],
            text: "附件是本周的会议纪要，请查收。",
            html: "",
            remoteBlocked: 0,
            attachments: [],
          }),
        );
      }
      const isShared = path.includes("w01");
      if (isShared) {
        return detailJson(
          mailItem({
            messageId: "mid:w01@test.local",
            seen: false,
            copies: [
              { accountId: "acc1", folder: "INBOX", uid: 1 },
              { accountId: "acc2", folder: "INBOX", uid: 1 },
            ],
            accounts: ["acc1", "acc2"],
            to: [{ name: "", address: "me@mail.example.cn" }],
            cc: [],
            text: "你好，你的面试的通知时间是周五下午三点，请提前十分钟到。",
            html: "",
            remoteBlocked: 0,
            attachments: [],
          }),
        );
      }
      return detailJson(
        mailItem({
          messageId: "mid:w03@test.local",
          subject: "HTML Newsletter",
          fromAddr: "newsletter@example.com",
          fromName: "",
          seen: false,
          to: [{ name: "", address: "me@mail.example.cn" }],
          cc: [],
          text: "",
          html: MAIL_DETAIL_HTML,
          remoteBlocked: 1,
          attachments: [
            {
              index: 0,
              filename: "logo.png",
              contentType: "image/png",
              size: 70,
              cid: "logo-inline",
              inline: true,
            },
            // 非内嵌附件：转发用例要把这个装回写信页（内嵌图不算附件）
            {
              index: 1,
              filename: "report.pdf",
              contentType: "application/pdf",
              size: 30,
              cid: null,
              inline: false,
            },
          ],
          // 原始邮件头（2026-10-07）：按原文顺序与折行
          headers: [
            { key: "From", line: "From: newsletter@example.com" },
            { key: "Subject", line: "Subject: HTML Newsletter" },
            { key: "Message-ID", line: "Message-ID: <w03@test.local>" },
          ],
        }),
      );
    }
    // 通讯录：CRUD + 自动收录 + 自动补全
    if (path === "/contacts" && route.request().method() === "GET") {
      const q = (url.searchParams.get("q") ?? "").toLowerCase();
      const items = contactStore.filter(
        (c) =>
          !q ||
          c.name.toLowerCase().includes(q) ||
          c.email.toLowerCase().includes(q) ||
          c.note.toLowerCase().includes(q),
      );
      return json({ items });
    }
    if (path === "/contacts" && route.request().method() === "POST") {
      const body = route.request().postDataJSON() as { name?: string; email?: string; note?: string };
      calls.contacts?.push({ method: "POST", body });
      if (!body.email?.includes("@")) {
        return route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "邮箱地址格式非法" }) });
      }
      const created = { id: `c${++contactSeq}`, name: body.name ?? "", email: body.email!, note: body.note ?? "" };
      contactStore.push(created);
      return route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify(created) });
    }
    if (path === "/contacts/known") {
      const saved = new Set(contactStore.map((c) => c.email.toLowerCase()));
      return json({ items: KNOWN_SENDERS.filter((k) => !saved.has(k.email)) });
    }
    if (path === "/contacts/suggest") {
      const q = (url.searchParams.get("q") ?? "").toLowerCase();
      if (!q) return json({ contacts: [], known: [] });
      const contacts = contactStore.filter(
        (c) => c.name.toLowerCase().includes(q) || c.email.toLowerCase().includes(q),
      );
      const saved = new Set(contactStore.map((c) => c.email.toLowerCase()));
      const known = KNOWN_SENDERS.filter(
        (k) =>
          !saved.has(k.email) &&
          (k.name.toLowerCase().includes(q) || k.email.toLowerCase().includes(q)),
      );
      return json({ contacts, known });
    }
    const contactMatch = path.match(/^\/contacts\/([^/]+)$/);
    if (contactMatch && route.request().method() === "PATCH") {
      const body = route.request().postDataJSON();
      calls.contacts?.push({ method: "PATCH", id: contactMatch[1], body });
      const c = contactStore.find((x) => x.id === contactMatch[1]);
      if (!c) return route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "联系人不存在" }) });
      Object.assign(c, body);
      return json(c);
    }
    if (contactMatch && route.request().method() === "DELETE") {
      calls.contacts?.push({ method: "DELETE", id: contactMatch[1] });
      const idx = contactStore.findIndex((x) => x.id === contactMatch[1]);
      if (idx < 0) return route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "联系人不存在" }) });
      contactStore.splice(idx, 1);
      return json({ ok: true });
    }
    return json({ error: `未打桩的端点: ${path}` });
  });
}

test.describe("站内邮件（/mail）", () => {
  test("游客：页面重定向到登录页，API 一律 401", async ({ page }) => {
    await page.goto("/mail", { waitUntil: "domcontentloaded" });
    await expect(page).toHaveURL(/\/login$/);
    const res = await page.request.get("/api/mail/messages");
    expect(res.status()).toBe(401);
    // 通讯录同样受守卫
    await page.goto("/mail/contacts", { waitUntil: "domcontentloaded" });
    await expect(page).toHaveURL(/\/login$/);
    const res2 = await page.request.get("/api/mail/contacts");
    expect(res2.status()).toBe(401);
  });

  test.describe("登录态（API 打桩）", () => {
    test.skip(!totpSecret, "未配置 TOTP_SECRET，跳过登录测试");

    /**
     * 两栏外壳（MAIL-AGENT.md 4.12）：宽屏左列表 / 右内容，窄屏退化为单栏。
     * 关键不变式：列表挂在 layout 上，列表 ⇄ 详情之间导航**不重新挂载**——
     * 用「给列表打个测试标记，导航后标记还在」来锁定（重新挂载会丢失标记）。
     */
    test("宽屏分栏：左列表 / 右内容，窄屏退化为单栏", async ({ page }) => {
      const calls = { flags: [] as unknown[], send: [], delete: [] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      // ---- 宽屏（≥lg = 1024）：两栏并排 ----
      await page.setViewportSize({ width: 1280, height: 900 });
      await gotoReady(page, "/mail");
      const listPane = page.locator('[data-slot="mail-pane-list"]');
      const detailPane = page.locator('[data-slot="mail-pane-detail"]');
      await expect(listPane).toBeVisible();
      await expect(detailPane).toBeVisible();

      const listBox = (await listPane.boundingBox())!;
      const detailBox = (await detailPane.boundingBox())!;
      expect(listBox.x + listBox.width, "列表必须完全在内容左侧").toBeLessThanOrEqual(detailBox.x);

      // 未选中邮件时右栏是占位说明（不是空白）
      await expect(detailPane.getByText("从左侧列表选择一封邮件")).toBeVisible();

      const rows = page.locator('[data-slot="mail-list"] > li');
      // ⚠ 2026-10-10 第七轮起默认 tab = 全部（含 s01 那封发件）→ 5 行
      await expect(rows).toHaveCount(5);

      // 给列表打标记 → 点开一封 → 标记必须还在（证明 layout 未重新挂载）
      await page.evaluate(() => {
        document.querySelector('[data-slot="mail-list"]')?.setAttribute("data-e2e-mark", "1");
      });
      await rows.nth(1).locator("[data-mail-row]").click();
      await expect(page).toHaveURL(/\/mail\/message\//);
      await expect(page.locator('[data-slot="mail-list"][data-e2e-mark="1"]')).toHaveCount(1);
      await expect(detailPane.getByRole("heading", { level: 2 }).first()).toBeVisible();
      // 详情页时间 = 具体发出时刻（绝对时间，含年份与时分），不是「N 天前」相对措辞
      const msgDate = detailPane.locator('[data-slot="mail-message-date"]');
      await expect(msgDate).toContainText("2026");
      await expect(msgDate).toContainText(/\d{1,2}:\d{2}/);
      await expect(msgDate).not.toContainText(/天前|ago/);
      // 当前打开的那封在列表里高亮（唯一）
      await expect(page.locator('[data-mail-row][aria-current="true"]')).toHaveCount(1);
      // 宽屏下「返回列表」让位给左栏列表；窄屏才需要
      await expect(page.getByRole("link", { name: "返回列表" })).toBeHidden();

      // ---- 窄屏（<lg）：单栏 ----
      await page.setViewportSize({ width: 420, height: 900 });
      await gotoReady(page, "/mail");
      await expect(listPane).toBeVisible();
      await expect(detailPane).toBeHidden();

      await page.locator('[data-slot="mail-list"] > li').nth(1).locator("[data-mail-row]").click();
      await expect(page).toHaveURL(/\/mail\/message\//);
      await expect(detailPane).toBeVisible();
      await expect(listPane).toBeHidden();
      await expect(page.getByRole("link", { name: "返回列表" })).toBeVisible();

      // 复位视口，避免影响后续用例
      await page.setViewportSize({ width: 1280, height: 720 });
    });

    /**
     * 面板高度固定（MAIL-AGENT.md 4.12）：宽屏下邮件面板铺满「视口 − 站点上下装饰」的
     * 剩余高度，与「全部 / 未读 / 星标」筛出多少封**无关**（此前「全部」会把页面撑长、
     * 未读/星标时又缩成一小条，用户反馈）。同时锁定：页面本身不滚（页脚收在折线处），
     * 长列表由面板内部滚动承接。
     */
    test("面板高度：宽屏下不随筛选结果多少而变（铺满剩余视口高度）", async ({ page }) => {
      const calls = { flags: [] as unknown[], send: [], delete: [] };
      await stubMailApi(page, calls);
      // ⚠ 覆盖桩：把 5 条样本复制成 20 条（内容高 ~1600px，远大于撑满后的滚区 ~394px）。
      //   原 5 条的内容高（405）与撑满值（394）几乎重合，「撑满」与「缩到内容高」两种状态
      //   无法区分——该用例 2026-10-04 因此误报过一次。20 条让判据有千像素级余量。
      //   ⚠ 覆盖桩要自己实现 filter / direction（2026-10-04 起默认视图 = 收件，会带 direction 参数），
      //   别把筛选也一并覆盖掉。
      const longList = [0, 1, 2, 3].flatMap((k) =>
        MAIL_LIST.map((m) => ({ ...m, messageId: `${m.messageId}~${k}` })),
      );
      await page.route("**/api/mail/messages*", (route) => {
        const sp = new URL(route.request().url()).searchParams;
        const filters = new Set((sp.get("filter") ?? "").split(",").filter(Boolean));
        const direction = sp.get("direction");
        let items = longList;
        if (filters.has("unseen"))
          items = items.filter((m) => !m.seen && m.copies.some((c) => c.folder.toUpperCase() === "INBOX"));
        if (filters.has("flagged")) items = items.filter((m) => m.flagged);
        if (direction === "received")
          items = items.filter((m) => m.copies.some((c) => c.folder.toUpperCase() === "INBOX"));
        if (direction === "sent")
          items = items.filter((m) => m.copies.every((c) => SENT_FOLDERS.has(c.folder.trim().toLowerCase())));
        return route.fulfill({
          contentType: "application/json",
          body: JSON.stringify({ items, next: null }),
        });
      });
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await page.setViewportSize({ width: 1280, height: 900 });
      await gotoReady(page, "/mail");

      const rows = page.locator('[data-slot="mail-list"] > li');
      const snap = () =>
        page.evaluate(() => {
          const el = document.querySelector('[data-slot="mail-list-scroll"]')!;
          const pane = document.querySelector('[data-slot="mail-pane-list"]')!;
          const d = document.documentElement;
          return {
            pane: Math.round(pane.getBoundingClientRect().height),
            scroller: Math.round(el.getBoundingClientRect().height),
            overflowY: getComputedStyle(el).overflowY,
            pageOverflow: d.scrollHeight - d.clientHeight,
          };
        });

      // 各视图 / 筛选的条数各不相同（收件 16 / 收件∩未读 12 / 收件∩星标 4 / 全部 20），能真正区分
      // 「高度是否随内容变」。2026-10-05 微调后：全部 / 收件 / 发件是视图 tab（role=tab），
      // 「未读」「星标」是 tab 行右侧的独立开关（role=button）——不再有同名「全部」撞车的歧义。
      // ⚠ 2026-10-10 第七轮起默认 tab = 全部（20 条）；本用例的基线是「收件 16」，
      //   故先显式切回收件（下面 16 / 12 / 4 / 20 四组数字都建立在这条基线上）
      await page.getByRole("tab", { name: "收件", exact: true }).click();
      await expect(rows).toHaveCount(16);
      const base = await snap();
      expect(base.overflowY, "长列表必须由面板内部滚动承接").toBe("auto");
      expect(base.pageOverflow, "页面本身不该被撑出滚动条（页脚收在折线处）").toBeLessThanOrEqual(1);
      // 判据：滚区被容器约束（远小于内容高），说明高度来自「面板 − 工具栏 − 底栏」。
      // 若回归成 shrink-to-fit，滚区会等于内容高 → 立刻红。
      const contentH = await page.evaluate(() => {
        const ul = document.querySelector('[data-slot="mail-list"]')!;
        return Math.round(ul.getBoundingClientRect().height);
      });
      expect(contentH, "桩数据应显著长于滚区（本判据的前提）").toBeGreaterThan(1000);
      expect(base.scroller, "面板必须撑满剩余高度，而不是缩到内容高").toBeLessThan(contentH - 200);

      const expectSameHeight = async (label: string, count: number) => {
        await expect(rows).toHaveCount(count);
        const now = await snap();
        expect(now.scroller, `切到「${label}」后面板高度不应变化`).toBe(base.scroller);
        expect(now.pane, `切到「${label}」后左栏高度不应变化`).toBe(base.pane);
        expect(now.pageOverflow).toBeLessThanOrEqual(1);
      };
      const unseenChip = page.getByRole("button", { name: "未读", exact: true });
      const flaggedChip = page.getByRole("button", { name: "星标", exact: true });
      await unseenChip.click();
      await expectSameHeight("收件∩未读", 12);
      await unseenChip.click(); // 关掉未读开关，避免与星标叠加
      await flaggedChip.click(); // 收件 ∩ 星标 = 4（星标是开关，与当前视图叠加）
      await expectSameHeight("收件∩星标", 4);
      await flaggedChip.click(); // 关掉星标再看全部
      await page.getByRole("tab", { name: "全部", exact: true }).click();
      await expectSameHeight("全部", 20);

      // 复位视口，避免影响后续用例
      await page.setViewportSize({ width: 1280, height: 720 });
    });

    /**
     * 容器宽度（MAIL-AGENT.md 4.12 / 4.13）：`/mail` 及三个子页面（compose / contacts / agent）
     * 的页面容器必须与站点标准列（顶栏 / 页脚）同宽同左缘。
     * 曾用 `max-w-7xl` 给两栏腾宽度（面板比顶栏 Logo 各多出一截）、`/mail/compose` 曾单独
     * 用 `max-w-3xl`（与 `/mail` 往返时标题左缘横移）——两处都被用户指出，2026-10 统一。
     * 一并覆盖 `/calendar`、`/ideas`：同为 owner 页面，跳转时标题位置同样不能晃。
     */
    test("容器宽度：与站点栏（顶栏 / 页脚）同一列宽，不比其它页面宽", async ({ page }) => {
      test.slow(); // 7 条 owner 路由整页导航，见文件顶部「超时预算」
      const calls = { flags: [] as unknown[], send: [], delete: [] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await page.setViewportSize({ width: 1280, height: 900 });
      for (const path of [
        "/mail",
        "/mail/compose",
        "/mail/contacts",
        "/mail/settings",
        "/mail/agent",
        "/calendar",
        "/ideas",
      ]) {
        await gotoReady(page, path);
        const m = await measureColumns(page);
        expect(m.container, `${path} 应有页面根容器`).not.toBeNull();
        expect(m.container!.w, `${path} 的页面容器必须与顶栏同宽（max-w-6xl）`).toBe(m.header!.w);
        expect(m.container!.w, `${path} 的页面容器必须与页脚同宽`).toBe(m.footer!.w);
        expect(m.container!.x, `${path} 的页面容器必须与顶栏左缘对齐`).toBe(m.header!.x);
      }

      // 复位视口，避免影响后续用例
      await page.setViewportSize({ width: 1280, height: 720 });
    });

    /**
     * 水合守卫（2026-10-07）：邮件页此前**没有任何控制台断言**（`collectPageErrors` 只用在
     * 首页），而 Base UI 的自动 id 一旦错位，唯一症状就是一条 hydration mismatch——没有
     * 任何用例会红。这条把「整页加载 + 水合」逐个邮件路由走一遍：
     * - 用 `gotoReady`（真实文档加载，真的走 SSR + hydration），不是 SPA 跳转；
     * - 断言没有水合不匹配、没有未捕获异常、没有其它 console 错误（`Failed to load
     *   resource` 网络噪音除外——桩里 agent 端点已有响应，真实环境缺 mailagentd 时才 502）。
     * ⚠ 已知的 dev-only 现象（**不是缺陷、不必追**）：改完 mail 相关文件而页面还开着时，
     *   旧 SSR HTML 与新客户端 chunk 会短暂错位，Base UI 的 useId 随之对不上 → 硬刷新即
     *   消失；生产构建 HTML/JS 同批产出，不会出现。见 AGENTS.md。
     */
    test("水合守卫：各邮件路由整页加载无 console 错误 / 无水合不匹配", async ({ page }) => {
      test.slow();
      const calls = { flags: [] as unknown[], send: [], delete: [] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      const errors: string[] = [];
      const onConsole = (msg: ConsoleMessage) => {
        if (msg.type() === "error") errors.push(msg.text());
      };
      const onPageError = (err: Error) => errors.push(`pageerror: ${err.message}`);
      page.on("console", onConsole);
      page.on("pageerror", onPageError);

      try {
        for (const path of ["/mail", "/mail/compose", "/mail/contacts", "/mail/settings", "/mail/agent"]) {
          errors.length = 0;
          await gotoReady(page, path); // 含 waitForHydration → 水合确实跑过
          await page.waitForTimeout(800); // 让挂载后的轮询/取数也把话说出来
          const hydration = errors.filter((e) => /hydrat|didn'?t match|did not match/i.test(e));
          expect(hydration, `${path} 出现水合不匹配：${hydration.join(" | ")}`).toEqual([]);
          const rest = errors.filter((e) => !/Failed to load resource/i.test(e));
          expect(rest, `${path} 控制台错误：${rest.join(" | ")}`).toEqual([]);
        }
      } finally {
        page.off("console", onConsole);
        page.off("pageerror", onPageError);
      }
    });

    test("合并视图：跨账号副本聚合 + 账号筛选 + 搜索", async ({ page }) => {
      const calls = { flags: [], send: [], delete: [] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      const rows = page.locator('[data-slot="mail-list"] > li');
      await expect(rows).toHaveCount(5); // 默认 tab = 全部（2026-10-10 第七轮起）
      // 多副本消息：账号色点 2 个，title 标注两个账号
      const shared = rows.nth(3).locator("span[title]");
      await expect(shared).toHaveAttribute("title", "主账号、学校");
      await expect(rows.nth(3).locator("span[title] > span")).toHaveCount(2);
      await expect(rows.nth(0)).toContainText("Report with attachment");

      // 账号筛选（2026-10-05 定稿 = 行 1 首个单选下拉）：开菜单选「学校」→ 只剩该账号 2 条；
      // 触发器常显当前账号（地址完整性的上限由菜单与底栏指示兜底）
      const accountTrigger = page.locator('button[aria-label="按账号筛选"]');
      await accountTrigger.click();
      await page.getByRole("menuitem", { name: /学校/ }).click();
      await expect(rows).toHaveCount(2);
      await expect(accountTrigger).toContainText("学校");

      // 搜索（2026-10-05 定稿 = 两段式：点搜索图标展开为输入框，300ms 防抖后发出 q 请求）
      await accountTrigger.click();
      await page.getByRole("menuitem", { name: /全部账号/ }).click();
      await page.getByRole("button", { name: "搜索", exact: true }).click();
      await page.getByPlaceholder("搜索邮件…").fill("面试");
      await expect(rows).toHaveCount(1);
      await expect(rows.nth(0)).toContainText("面试通知");
    });

    test("列表：视图切换 + 未读筛选 + 方向角标 + 行内快捷操作 + 键盘导航", async ({ page }) => {
      const calls = { flags: [] as unknown[], send: [], delete: [] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      const rows = page.locator('[data-slot="mail-list"] > li');
      // ⚠ 默认 tab 已于 2026-10-10 第七轮改为「全部」（默认值本身另有专门用例锁定）；
      //   本用例的其余断言都建立在「收件 4 行」上，故先切过去
      await page.getByRole("tab", { name: "收件", exact: true }).click();
      await expect(rows).toHaveCount(4);

      // 未读计数挂在「未读」开关上、不在「收件」tab（2026-10-05 用户定稿：发件不可能有
      // 未读，计数挂在方向 tab 上语义刻意）——acc1=3 + acc2=0，账号未读口径 = INBOX 未读。
      // 2026-10-05 二稿：计数改为「未读」文字右上角的无胶囊上标角标（不带括号）
      await expect(page.locator('[data-slot="unseen-count"]')).toHaveText("3");
      await expect(page.getByRole("tab", { name: "收件" })).not.toContainText("3");

      // Tab 顺序（2026-10-08 定稿）：全部 / 收件 / 发件 / 草稿 / 垃圾 = **5 个**
      // （草稿与垃圾都不算入「全部」——两者都是独立的固定用途，不是"随便挑一个文件夹看"；
      //   曾试过并已删除的是「任意文件夹」视图，原因见 mail-client.tsx 的 ViewFilter 注释）。
      // 未读、星标是右侧开关不是 tab。⚠ 中文下 5 个 tab 实测 232px、容器 234px，刚好放得下；
      // 英文放不下时「草稿/垃圾」会收进 chevron 下拉（另有用例锁定）。
      const viewTabs = page.locator('[aria-label="切换邮件视图"] [role="tab"]');
      await expect(viewTabs).toHaveCount(5);
      await expect(viewTabs.nth(0)).toHaveText("全部");
      await expect(viewTabs.nth(1)).toContainText("收件");
      await expect(viewTabs.nth(2)).toHaveText("发件");
      await expect(viewTabs.nth(3)).toHaveText("草稿");
      await expect(viewTabs.nth(4)).toHaveText("垃圾");
      // 方向配色：收件下划线 emerald / 发件 amber（与头像方向角标同色）
      await expect(viewTabs.nth(1)).toHaveClass(/data-active:after:bg-emerald-600/);
      await expect(viewTabs.nth(2)).toHaveClass(/data-active:after:bg-amber-600/);
      // ⚠ 行内不变量（2026-10-07 用户报）：右侧两个开关必须与 tab 条**同一行**。
      // 已删的第五个 tab 正是把「未读 / 星标」挤到了第二行，这条断言就是它的哨兵。
      // 判据用「垂直区间是否重叠」而非具体坐标——换字号 / 行高都不会误报。
      const tabsBox = (await viewTabs.first().boundingBox())!;
      const switchesBox = (await page.locator('[aria-label="快捷筛选（未读 / 星标）"]').boundingBox())!;
      const sameRow =
        tabsBox.y < switchesBox.y + switchesBox.height && switchesBox.y < tabsBox.y + tabsBox.height;
      expect(sameRow, "「未读 / 星标」开关被挤出了 tab 所在行").toBe(true);

      // 账号未读徽章（4.2）：2026-10-05 起在行 1 账号下拉的菜单里（acc1 = 3；acc2 = 0 不显示）
      const accountTrigger = page.locator('button[aria-label="按账号筛选"]');
      await accountTrigger.click();
      await expect(page.getByRole("menuitem", { name: /主账号/ })).toContainText("3");
      await expect(page.getByRole("menuitem", { name: /学校/ })).not.toContainText("0");
      await page.keyboard.press("Escape");

      // 附件指示（4.2）：第一行（w04）有回形针
      // ⚠ 必须 `exact: true`（2026-10-11）：整行按钮现在有自己的可访问名，里面**也含**
      //    「含附件」这几个字（见 4.22），非精确匹配会同时命中行按钮与回形针两处。
      await expect(rows.nth(0).getByLabel("含附件", { exact: true })).toBeVisible();
      await expect(rows.nth(1).getByLabel("含附件", { exact: true })).toHaveCount(0);

      // 「未读」是独立开关（可与任意视图叠加）：收件 ∩ 未读 = 3 条（w03 已读被滤掉）
      const unseenChip = page.getByRole("button", { name: "未读", exact: true });
      const flaggedChip = page.getByRole("button", { name: "星标", exact: true });
      await unseenChip.click();
      await expect(rows).toHaveCount(3);
      /**
       * **开关上的数字不随视图变、列表跟着视图变**（2026-10-10 第六轮用户报障的正面契约：
       * 当时开关写 2、点开却列出 7 封——角标数收件箱未读、筛选数所有文件夹）。
       * 数字来自 `/accounts` 的 `unread`（账号范围统计），条数来自 `/messages?filter=unseen`；
       * 「数字 == 该范围内未读条数」这条**服务端口径**的不变量在
       * `webmail/test/folders.test.ts`（未读 = 收件箱未读）与 `api.test.ts` 里锁定，
       * 前端这里只锁「切到「全部」后筛选结果不变、数字也不被切 tab 带跑」。
       */
      await page.getByRole("tab", { name: "全部", exact: true }).click();
      await expect(rows).toHaveCount(3);
      await expect(page.locator('[data-slot="unseen-count"]')).toHaveText("3");
      await page.getByRole("tab", { name: "收件", exact: true }).click();
      await expect(rows).toHaveCount(3);
      // 「星标」同样是开关（2026-10-05 起不再是视图 tab）：收件 ∩ 星标 = 1 封
      await unseenChip.click();
      await flaggedChip.click();
      await expect(rows).toHaveCount(1);
      await expect(rows.nth(0)).toContainText("Weekly Digest");
      // 两个开关可同时开启（ToggleGroup 必须 multiple）：星标 ∩ 未读 = 1（Weekly Digest 未读）
      await unseenChip.click();
      await expect(unseenChip).toHaveAttribute("aria-pressed", "true");
      await expect(flaggedChip).toHaveAttribute("aria-pressed", "true");
      await expect(rows).toHaveCount(1);
      await unseenChip.click();
      await flaggedChip.click();

      // 「未读」的蓝全站只有一档（2026-10-16 用户报「几处未读的颜色不统一」后统一，
      // 低饱和靛蓝，见 components/mail/unread-color.ts）：「未读」开关未激活 = 线框环
      // （无蓝）、激活 = 实心蓝点——与相邻「星标」（线框 → 实心）同构。色值本身不锁，
      // 契约是「四处一致」（列表点 / 顶栏入口点 / 大标题角标 / 本开关激活点，互相比对）。
      // ⚠ 开关点判据取**计算样式**而不是类名：Tailwind 变体类（group-aria-pressed/toggle:*）
      //   的字面量恒在 class 里，toHaveClass 的子串匹配会恒真。
      const dotStyle = () =>
        unseenChip.locator('[data-slot="unseen-dot"]').evaluate((el) => {
          const cs = getComputedStyle(el);
          return { bg: cs.backgroundColor, border: cs.borderTopColor };
        });
      // 未激活 = 线框环（无底色）。⚠ 必须 poll：点上有 `transition-colors`，裸读会撞上
      // 「实心蓝正在褪色」的中间帧（2026-10-16 全量实测：读到蓝 10% alpha 的中间值直接红）
      await expect
        .poll(async () => (await dotStyle()).bg, { message: "未激活的开关点最终应褪到无底色（线框环）" })
        .toBe("rgba(0, 0, 0, 0)");
      await unseenChip.click();
      await expect(rows).toHaveCount(3);
      const rowDotColor = await rows
        .nth(0)
        .locator('[data-slot="mail-unread-badge"]')
        .evaluate((el) => getComputedStyle(el).backgroundColor);
      // 激活 = 实心蓝点：与列表点同色，且 bg 与 border 同值（实心）；色值本身不锁
      //（全站一档的契约是「四处一致」，值可随设计调整，见 components/mail/unread-color.ts）
      await expect
        .poll(dotStyle, { message: "激活后应与列表点同色（bg 与 border 同值 = 实心蓝点）" })
        .toEqual({ bg: rowDotColor, border: rowDotColor });
      await unseenChip.click();
      await expect(unseenChip).toHaveAttribute("aria-pressed", "false");

      // 方向视图（2026-10-04 改版为 Tabs）：「发件」= 副本全在「已发送」的（1 封 s01）；
      // 「收件」= 有 INBOX 副本的（4 封，s01 被排除）
      await page.getByRole("tab", { name: "发件", exact: true }).click();
      await expect(rows).toHaveCount(1);
      await expect(rows.nth(0)).toContainText("Re: 会议纪要");
      await page.getByRole("tab", { name: "收件", exact: true }).click();
      await expect(rows).toHaveCount(4);
      await expect(rows.nth(0)).not.toContainText("Re: 会议纪要");

      // 视图与未读开关互相独立、可叠加：停在「收件」时打开「未读」→ 未读的收件 3 封，
      // 收件 tab 保持选中（aria-selected）
      await unseenChip.click();
      await expect(rows).toHaveCount(3);
      await expect(page.getByRole("tab", { name: "收件" })).toHaveAttribute("aria-selected", "true");
      await unseenChip.click();
      await page.getByRole("tab", { name: "全部", exact: true }).click();
      await expect(rows).toHaveCount(5);

      // 未读角标：未读行（w04/w02/w01）的头像有蓝色角标，已读行（w03）没有
      await expect(rows.nth(0).locator('[data-slot="mail-unread-badge"]')).toHaveCount(1);
      await expect(rows.nth(1).locator('[data-slot="mail-unread-badge"]')).toHaveCount(0);
      await expect(rows.nth(2).locator('[data-slot="mail-unread-badge"]')).toHaveCount(1);
      // 未读点的颜色：全站唯一一档（2026-10-16 起为低饱和靛蓝，见 components/mail/unread-color.ts）。
      // 判据取「与顶栏「邮箱」入口点计算样式相等」而不是具体色值/类名——值可以调，四处一致才是契约
      const navDot = page.locator('a[href="/mail"] [data-slot="mail-unread-badge"]');
      await expect(navDot).toBeVisible();
      const listDotColor = await rows
        .nth(0)
        .locator('[data-slot="mail-unread-badge"]')
        .evaluate((el) => getComputedStyle(el).backgroundColor);
      expect(await navDot.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(listDotColor);
      // 方向角标（2026-10-04 双向标记，用户指定）：每行都有；收件 ↙ / 发件 ↗
      await expect(rows.locator('[data-slot="mail-direction-badge"]')).toHaveCount(5);
      await expect(rows.nth(0).locator('[data-slot="mail-direction-badge"]')).toHaveAttribute("data-direction", "received");
      await expect(rows.nth(4).locator('[data-slot="mail-direction-badge"]')).toHaveAttribute("data-direction", "sent");
      // 方向配色（2026-10-05 用户指定）：收件 ↙ emerald / 发件 ↗ amber（箭头着色，徽章底中性）
      await expect(rows.nth(0).locator('[data-slot="mail-direction-badge"] svg')).toHaveClass(/text-emerald-600/);
      await expect(rows.nth(4).locator('[data-slot="mail-direction-badge"] svg')).toHaveClass(/text-amber-600/);

      // 已读/未读视觉区分（勿改回 bg-primary 灰点、勿改回独立圆点列）：未读 = 头像蓝角标 + 发件人/主题加粗 + 前景色；
      // 已读 = 无角标 + 发件人次要色 + 主题 text-foreground/80（2026-10-16 起主题不再退到次要色——
      // 它与摘要合并到同一行后，两者同色会糊成一片，分不出来）
      // 大标题角标与列表点同色（「四处一致」的第三处；第四处 = 开关激活点，已在开关段落与列表点比过）
      const titleBadge = page.locator('[data-slot="mail-unread-count"]');
      await expect(titleBadge).toBeVisible();
      expect(await titleBadge.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(listDotColor);
      // 每行都有头像（已读行不留空白槽）
      await expect(rows.locator('[data-slot="avatar"]')).toHaveCount(5);
      const rowStyle = (row: Locator) =>
        row.locator("[data-mail-row]").evaluate((el) => {
          const [sender, subjectBlock] = Array.from(el.querySelectorAll<HTMLElement>("span.truncate"));
          // 主题与摘要在合并块内：第一个内层 span = 主题，最后一个 = 摘要（无摘要时两侧同一）
          const inner = subjectBlock.querySelectorAll<HTMLElement>("span");
          const subject = inner[0];
          const snippet = inner[inner.length - 1];
          const cs = (n: HTMLElement) => getComputedStyle(n);
          return {
            senderWeight: cs(sender).fontWeight,
            senderColor: cs(sender).color,
            subjectWeight: cs(subject).fontWeight,
            subjectColor: cs(subject).color,
            snippetColor: cs(snippet).color,
          };
        });
      const unreadStyle = await rowStyle(rows.nth(0));
      const readStyle = await rowStyle(rows.nth(1));
      expect(Number(unreadStyle.senderWeight)).toBeGreaterThanOrEqual(600);
      expect(Number(unreadStyle.subjectWeight)).toBeGreaterThanOrEqual(600);
      expect(Number(readStyle.senderWeight)).toBeLessThan(600);
      expect(Number(readStyle.subjectWeight)).toBeLessThan(600);
      // 未读行发件人与已读行发件人颜色不同（前景色 vs 次要色）
      expect(readStyle.senderColor).not.toBe(unreadStyle.senderColor);
      // 主题 + 摘要合并一行后，层次靠主题/摘要的色差：未读行、已读行的主题都必须比摘要深，
      // 否则（已读行主题、摘要同为灰）两者在同一行里分不出来
      expect(unreadStyle.subjectColor).not.toBe(unreadStyle.snippetColor);
      expect(readStyle.subjectColor).not.toBe(readStyle.snippetColor);

      // 行内快捷操作（4.9）：hover 显现；点星标 → POST flags 乐观更新
      // ⚠ 两处都 `exact: true`（2026-10-11）：整行按钮的可访问名里含「已加星标」，
      //    而非精确匹配的「加星标」是它的子串——给某一行加星之后，非精确查询会同时命中
      //    行按钮与该行动作按钮（见 4.22）。
      await rows.nth(0).hover();
      await rows.nth(0).getByRole("button", { name: "加星标", exact: true }).click();
      await expect.poll(() => calls.flags.length).toBe(1);
      expect(calls.flags[0]).toEqual({ messageId: "mid:w04@test.local", flagged: true });
      await expect(rows.nth(0).getByRole("button", { name: "取消星标", exact: true })).toHaveCount(1);
      // 星标是前景色（黑/白，shadcn 风格；2026-10-04 用户反馈「应该是黑的」），不再是琥珀色：
      // 已加星的星 svg fill 与页面前景色一致（amber-500 时二者不等）
      const starFill = await rows
        .nth(0)
        .getByRole("button", { name: "取消星标", exact: true })
        .locator("svg")
        .evaluate((el) => getComputedStyle(el).fill);
      const foreground = await page.evaluate(() => getComputedStyle(document.body).color);
      expect(starFill, "已加星的星标应为前景色（黑/白），而非琥珀色").toBe(foreground);

      // 键盘导航（4.9）：↓ 下移一行，↑ 回移
      // ⚠ 2026-10-10 用户定稿：删掉 j / k（只保留方向键）——别按 vim 习惯改回来
      await rows.nth(0).locator("[data-mail-row]").focus();
      await page.keyboard.press("ArrowDown");
      await expect(rows.nth(1).locator("[data-mail-row]")).toBeFocused();
      await page.keyboard.press("ArrowUp");
      await expect(rows.nth(0).locator("[data-mail-row]")).toBeFocused();
    });

    /**
     * 列表行的**可访问名**（2026-10-11，原改进清单第 9 条「列表行的可访问名太长」）。
     *
     * 整行是一个 `<button>`：不给 `aria-label` 时，名字由**全部后代文本**按 DOM 顺序拼出来，
     * 摘要（几十个字的预览）也在里面——读屏扫列表时听到的是一串没停顿的长句，最先失去的
     * 恰好是「这是谁、什么事、什么时候」。
     *
     * 这条锁三件事，后两件是对照组，防「随便写个常量也能过」：
     * ① 名字是**短句**：对方 / 主题 / 时间 / 状态都在，**摘要不在**；
     * ② 状态**逐行算**：未读行带「未读」、已读行不带；
     * ③ 连接符**随语言走**：zh-CN 下是顿号（不是空格、不是写死的逗号）。
     */
    test("列表行：可访问名是短句（对方 / 主题 / 时间 / 状态），摘要不进名字", async ({ page }) => {
      const calls = { flags: [] as unknown[], send: [], delete: [] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      await page.getByRole("tab", { name: "全部", exact: true }).click();
      const rows = page.locator('[data-slot="mail-list"] > li');
      // 行序 = 服务端给的 date DESC：0 = w04（未读 / 含附件 / boss@example.com，无 fromName）
      const legalLabel = await rows.nth(0).locator("[data-mail-row]").getAttribute("aria-label");
      expect(legalLabel, "整行必须显式给 aria-label——不给就会把摘要一起拼进名字").toBeTruthy();
      const name = legalLabel ?? "";

      expect(name, "对方").toContain("boss@example.com");
      expect(name, "主题").toContain("Report with attachment");
      expect(name, "附件状态").toContain("含附件");
      expect(name, "未读状态").toContain("未读");
      expect(name, "方向").toContain("收件");
      expect(name, "摘要（预览）不该进可访问名").not.toContain("See attached report.");
      expect(name, "中文用顿号连接（ListFormat narrow + conjunction）").toContain("、");

      // ② 状态逐行算：w03 已读，名字里不该出现「未读」
      const readLabel = (await rows.nth(1).locator("[data-mail-row]").getAttribute("aria-label")) ?? "";
      expect(readLabel).toContain("HTML Newsletter");
      expect(readLabel, "已读行不提「未读」").not.toContain("未读");
      // ③ 名字里的主题与**可见文本**一致（防 label 与真实数据错位）
      await expect(rows.nth(1)).toContainText("HTML Newsletter");
    });

    /**
     * 列表会话聚合（2026-10-10）：同一会话（服务端给的 `threadKey` 相同）只占一行，
     * 行尾给「N 封」与展开箭头，点开**就地展开**成多行。
     *
     * ⚠ 选择模式下不聚合：多选要精确到某一封，5 封并成一行后「勾选这一行」选中了谁
     *   就说不清了（后端批量操作按 messageId 走）。
     */
    test("列表：同一会话聚成一行、可就地展开；选择模式下不聚合", async ({ page }) => {
      const calls = { flags: [], send: [], delete: [], listStore: undefined as unknown[] | undefined };
      await stubMailApi(page, calls);
      calls.listStore = [
        mailItem({
          messageId: "mid:th3@test.local",
          date: "2026-09-25T05:00:00.000Z",
          subject: "Re: 预算讨论",
          fromAddr: "b@example.com",
          threadKey: "mid:th-root@test.local",
        }),
        mailItem({
          messageId: "mid:th2@test.local",
          date: "2026-09-25T04:00:00.000Z",
          subject: "Re: 预算讨论",
          fromAddr: "a@example.com",
          threadKey: "mid:th-root@test.local",
        }),
        mailItem({
          messageId: "mid:th1@test.local",
          date: "2026-09-25T03:00:00.000Z",
          subject: "预算讨论",
          fromAddr: "me@example.com",
          threadKey: "mid:th-root@test.local",
        }),
        mailItem({
          messageId: "mid:solo@test.local",
          date: "2026-09-25T02:00:00.000Z",
          subject: "独立的一封",
          threadKey: "mid:solo@test.local",
        }),
      ];
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);
      await gotoReady(page, "/mail");

      const rows = page.locator('[data-slot="mail-list"] > li');
      // 会话一行 + 独立一行 = 2 行（聚合前是 4 行）
      await expect(rows).toHaveCount(2);
      const toggle = page.locator('[data-slot="mail-thread-toggle"]');
      await expect(toggle).toHaveCount(1);
      await expect(toggle).toContainText("3 封");
      // 独立那封没有计数（不聚合的单封行与从前逐像素一致）
      await expect(rows.nth(1).locator('[data-slot="mail-thread-toggle"]')).toHaveCount(0);

      // ⚠ 行尾几何（2026-10-12 用户截图报「日期被挤成一团」）：日期（非悬浮）与悬浮动作条
      //   都必须**完全落在计数按钮左侧**。旧实现是按「箭头只有 20px」估的 reserve（40px），
      //   而计数按钮实际从行右缘吃掉 ≈67px：非悬浮时日期与「N 封」叠印成「10月10日封」，
      //   悬浮时动作条右端的「删除」被它压掉一半（点下去命中的是计数按钮）。
      const toggleBox = (await toggle.boundingBox())!;
      const dateBox = (await rows.nth(0).locator("span.ml-auto").boundingBox())!;
      expect(
        dateBox.x + dateBox.width,
        "日期右缘必须落在计数按钮左侧（否则两者叠印）",
      ).toBeLessThanOrEqual(toggleBox.x);
      await rows.nth(0).hover();
      await expect(rows.nth(0).locator("span.ml-auto"), "悬浮时日期让位").toHaveCSS(
        "visibility",
        "hidden",
      );
      const delBox = (await rows.nth(0).getByRole("button", { name: "删除" }).boundingBox())!;
      expect(
        delBox.x + delBox.width,
        "悬浮动作条不许压到计数按钮（否则「删除」点不到）",
      ).toBeLessThanOrEqual(toggleBox.x);
      await page.mouse.move(0, 0);

      // 就地展开：多出组内其它两封
      await toggle.click();
      await expect(page.locator('[data-slot="mail-thread-child"]')).toHaveCount(2);
      await expect(rows).toHaveCount(4);
      await expect(rows.nth(1)).toContainText("Re: 预算讨论");

      // 子行的可访问名同一条契约（2026-10-11）：也是短句，且**不含方向 / 附件**——
      // 子行本来就不渲染那两枚角标，「听到的」必须与「看到的」一致
      const childLabel = (await rows.nth(1).locator("[data-mail-row]").getAttribute("aria-label")) ?? "";
      expect(childLabel).toContain("张老师");
      expect(childLabel).toContain("Re: 预算讨论");
      expect(childLabel, "子行没渲染方向角标，名字里也就不提方向").not.toContain("收件");
      expect(childLabel, "子行没渲染方向角标，名字里也就不提方向").not.toContain("发件");

      // 收起
      await toggle.click();
      await expect(page.locator('[data-slot="mail-thread-child"]')).toHaveCount(0);
      await expect(rows).toHaveCount(2);

      // 选择模式下不聚合：每封各占一行、计数消失
      await rows.nth(0).hover();
      await rows.nth(0).getByRole("button", { name: "选择" }).click();
      await expect(rows).toHaveCount(4);
      await expect(page.locator('[data-slot="mail-thread-toggle"]')).toHaveCount(0);
    });

    /**
     * 「标为垃圾」的撤销（2026-10-10 用户要求）：这个动作此前既没有确认也没有撤销。
     *
     * 撤销走 `POST /unmove`——MOVE 之后垃圾夹里那份的 UID 已经变了，前端手里的 copies
     * 全是过期的，只能由服务端按 Message-ID 现场定位再搬回**原文件夹**。
     */
    test("列表：标为垃圾后可从 toast 撤销（走 /unmove，按原文件夹搬回）", async ({ page }) => {
      const calls = {
        flags: [],
        send: [],
        delete: [],
        move: [] as unknown[],
        unmove: [] as unknown[],
        // ⚠ 同步故意慢：撤销后那一行应当**零等待**地回到列表（不能等完同步才重取）
        syncDelayMs: 4000,
      };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);
      await gotoReady(page, "/mail");

      const rows = page.locator('[data-slot="mail-list"] > li');
      const first = rows.nth(0);
      await first.hover();
      await first.getByRole("button", { name: "标为垃圾" }).click();
      await expect.poll(() => calls.move.length).toBe(1);
      expect(calls.move[0]).toEqual({
        copies: [{ accountId: "acc1", folder: "INBOX", uid: 1 }],
        to: "\\Junk",
      });
      await expect(rows).toHaveCount(4);

      // 结果 toast 上挂着「撤销」
      const undo = page.locator('[data-slot="toast-action"]').first();
      await expect(undo).toHaveText("撤销");
      await undo.click();

      await expect.poll(() => calls.unmove.length).toBe(1);
      // targets = **搬走前**那份 copies 的（账号, 文件夹）——即各自要回到的地方
      expect(calls.unmove[0]).toEqual({
        messageId: "mid:w04@test.local",
        targets: [{ accountId: "acc1", folder: "INBOX" }],
      });
      await expect(page.locator('[data-slot="toast-title"]').first()).toContainText("已移回收件箱");
      // 零等待：同步还在跑（桩延迟 4 秒），那一行就该已经回到列表里了
      await expect(rows.filter({ hasText: "Report with attachment" })).toHaveCount(1, { timeout: 1500 });
    });

    /**
     * 「垃圾」tab 里的整理动作是「移出垃圾」（2026-10-10 用户要求）：邮件已经在垃圾夹里了，
     * 那里再给一枚「标为垃圾」是空操作（服务端会回「它本来就在垃圾邮件里」）。
     *
     * ⚠ 判据是**副本位置**（副本全在垃圾夹），不是"当前 tab"：同一封邮件在「全部」「搜索」
     *   里也会出现，而动作取决于它现在在哪。「全部」视图里打开一封只存在于垃圾夹的邮件，
     *   给的动作同样应该是这个（否则点了没反应）。
     */
    test("垃圾视图：动作是「移出垃圾」，走 /move 搬到 INBOX（且零等待）", async ({ page }) => {
      const calls = {
        flags: [],
        send: [],
        delete: [],
        junkSynced: true,
        junkFolderItems: true,
        move: [] as unknown[],
        // ⚠ 同步故意**慢**：实现里若写成「等完同步再刷新」，下面那条 1.5 秒内消失的
        //   断言就会红。这正是用户报的「移出垃圾很慢、延迟很高」那个 bug 的护栏。
        syncDelayMs: 4000,
      };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);
      await gotoReady(page, "/mail?view=junk");

      const rows = page.locator('[data-slot="mail-list"] > li');
      const row = rows.first();
      await expect(row).toContainText("中奖通知");
      await row.hover();
      // 给的是「移出垃圾」，「标为垃圾」不该出现
      await expect(row.getByRole("button", { name: "移出垃圾" })).toHaveCount(1);
      await expect(row.getByRole("button", { name: "标为垃圾" })).toHaveCount(0);

      await row.getByRole("button", { name: "移出垃圾" }).click();
      await expect.poll(() => calls.move.length).toBe(1);
      // ⚠ 用**普通的 /move**（不是 /unmove）：手里那份 copies 是垃圾夹里的**当前**副本，
      //   uid 有效，搬去 INBOX 而已。/unmove 那套「按 Message-ID 现场定位」是给撤销用的
      //   （那里 uid 已变），代价是拉整个垃圾夹的头。
      expect(calls.move[0]).toEqual({
        copies: [{ accountId: "acc1", folder: "垃圾邮件", uid: 42 }],
        to: "INBOX",
      });
      await expect(page.locator('[data-slot="toast-title"]').first()).toContainText("已移出垃圾");
      // 零等待：同步还在跑（桩延迟 4 秒），这一行就该已经摘掉了
      await expect(rows).toHaveCount(0, { timeout: 1500 });
    });

    /**
     * 双副本（INBOX + 垃圾）的「移出垃圾」（2026-10-29 报告）：
     * 旧实现走 `/delete`（MOVE 到回收站），某些服务商直接拒绝（toast
     * 「MOVE 失败: JUNK ⇄ Deleted Messages」）。现在只硬删垃圾副本（`purge: true`）。
     */
    test("垃圾视图：双副本邮件「移出垃圾」走 purge（不会搬进回收站）", async ({ page }) => {
      const calls = {
        flags: [],
        send: [],
        delete: [] as unknown[],
        junkSynced: true,
        junkFolderItems: true,
        junkDualCopy: true,
      };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);
      await gotoReady(page, "/mail?view=junk");

      const row = page.locator('[data-slot="mail-list"] > li').first();
      await expect(row).toContainText("中奖通知");
      await row.hover();
      await row.getByRole("button", { name: "移出垃圾" }).click();

      await expect.poll(() => calls.delete.length).toBe(1);
      expect(calls.delete[0]).toMatchObject({
        purge: true,
        copies: [{ accountId: "acc1", folder: "垃圾邮件", uid: 42 }],
      });
      await expect(page.locator('[data-slot="toast-title"]').first()).toContainText("已移出垃圾");
    });

    /**
     * 附件预览（2026-10-10）：图片给缩略图、纯文本可就地读；其余类型仍是下载链接
     * （后端只对图片与纯文本放行 inline，前端不越界）。
     */
    test("附件：图片给缩略图、纯文本就地读，点击开预览弹窗", async ({ page }) => {
      const calls = {
        flags: [],
        send: [],
        delete: [],
        attachmentDemoIds: ["mid:attach1@test.local"],
      };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);
      await gotoReady(
        page,
        `/mail/message/${Buffer.from("mid:attach1@test.local", "utf8").toString("base64url")}`,
      );

      // 图片那一件是缩略图按钮（不是"下载"链接）
      const thumb = page.locator('[data-slot="mail-attachment-thumb"]');
      await expect(thumb).toHaveCount(1);
      await expect(thumb.locator("img")).toHaveAttribute("src", /\/attachment\/0$/);

      const dialog = page.locator('[data-slot="mail-attachment-preview"]');
      await thumb.click();
      await expect(dialog).toBeVisible();
      await expect(dialog.locator("img")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);

      // 纯文本：点开就地读（内容来自 /attachment/1）
      await page.getByRole("button", { name: /notes\.txt/ }).click();
      await expect(dialog).toBeVisible();
      await expect(dialog.locator('[data-slot="mail-attachment-text"]')).toContainText("纪要要点");
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
    });

    /**
     * 附件区可折叠（2026-10-16 用户要求）。
     *
     * 形态与「会话」一致：标题行就是开关（右侧 chevron、`aria-expanded` + `aria-controls`），
     * 折叠用 grid 轨道 1fr↔0fr 过渡。**默认展开**且**不做自动折叠**——附件是内容，
     * 它没有「压到一行还能看」的替身形态，收起来就是彻底看不见（与会话的差别就在这里）。
     *
     * ⚠ 判据是**几何**（面板高度归零、段落高度收缩），不是「data-open 变了」：
     *   CSS 写错时属性照样会翻，只有量高度才骗不过去。
     * ⚠ 纸面上强制展开（globals.css）：屏幕上的收起只是把高度让给正文，纸上没有这个矛盾。
     */
    test("详情页：附件区可折叠（默认展开 → 收起腾出高度 → 再展开），纸面仍展开", async ({ page }) => {
      const calls = { flags: [] as unknown[], send: [], delete: [] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      await page.locator('[data-slot="mail-list"] > li').nth(0).locator("[data-mail-row]").click();
      await expect(page).toHaveURL(/\/mail\/message\//);

      const section = page.locator('[data-slot="mail-attachments"]');
      const panel = page.locator('[data-slot="mail-attachments-panel"]');
      const toggle = page.locator('[data-slot="mail-attachments-toggle"]');
      const item = panel.locator("li").first();
      const heightOf = (loc: typeof section) =>
        loc.evaluate((el) => Math.round(el.getBoundingClientRect().height));

      // 默认展开：条目可见，段落 = 标题行 + 附件条目
      await expect(section).toHaveAttribute("data-open", "true");
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      await expect(item).toBeVisible();
      const openH = await heightOf(section);
      expect(await heightOf(panel), "展开时面板有高度").toBeGreaterThan(20);

      // 收起：面板高度归零 + 整块 inert（不可点、不可聚焦、不进读屏），段落只剩标题行。
      // ⚠ 不用 `expect(item).toBeHidden()`：被祖先 `overflow-hidden` 裁掉不算 Playwright
      //   的「隐藏」（它只看元素自己的盒），那条件永真
      await toggle.click();
      await expect(section).toHaveAttribute("data-open", "false");
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await expect.poll(() => heightOf(panel)).toBeLessThanOrEqual(1);
      await expect(panel).toHaveAttribute("inert", "");
      expect(await heightOf(section), "收起后只剩一行标题").toBeLessThan(openH - 20);

      // 再点开：回到展开态（开关是双向的，不是一次性收起）
      await toggle.click();
      await expect(section).toHaveAttribute("data-open", "true");
      await expect.poll(() => heightOf(panel)).toBeGreaterThan(20);
      await expect(panel).not.toHaveAttribute("inert", "");
      await expect(item).toBeVisible();

      // 折叠着打印：纸上照样展开（否则「收起过附件」= 纸上少一段附着信息）
      await toggle.click();
      await expect.poll(() => heightOf(panel)).toBeLessThanOrEqual(1);
      await page.emulateMedia({ media: "print" });
      await expect.poll(() => heightOf(panel), { message: "纸面上强制展开" }).toBeGreaterThan(20);
      // chevron 是屏幕上的展开指示，纸上没有意义（data-print="hide"）
      await expect(toggle.locator("svg")).toBeHidden();
      await page.emulateMedia({ media: "screen" });
    });

    /**
     * 日历邀请一键加入（2026-10-10）：把邮件里的 .ics 接到已有的 CalDAV 写入上。
     *
     * ⚠ 锁「原样上传」：`RRULE` / `VALARM` 必须出现在请求体里——解析重建会静默丢掉它们，
     *   用户的会议从此不重复、不提醒，而界面上完全看不出来。
     */
    test("日历邀请：解析出会议信息并可一键加入日历（原文原样上传）", async ({ page }) => {
      const calls = {
        flags: [],
        send: [],
        delete: [],
        attachmentDemoIds: ["mid:attach1@test.local"],
      };
      await stubMailApi(page, calls);
      const invites: { ics?: string }[] = [];
      await page.route("**/api/calendar/events", (route) => {
        invites.push(route.request().postDataJSON() as { ics?: string });
        return route.fulfill({
          contentType: "application/json",
          body: JSON.stringify({ ok: true, uid: "invite-2026-1103@example.com" }),
        });
      });
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);
      await gotoReady(
        page,
        `/mail/message/${Buffer.from("mid:attach1@test.local", "utf8").toString("base64url")}`,
      );

      const section = page.locator('[data-slot="mail-calendar-invite"]');
      await expect(section).toBeVisible();
      // 解析出来的会议名与地点（给用户看清楚要加的是什么）
      await expect(section).toContainText("项目评审会");

      await section.getByRole("button", { name: "加入日历" }).click();
      await expect.poll(() => invites.length).toBe(1);
      expect(invites[0].ics).toContain("BEGIN:VEVENT");
      expect(invites[0].ics).toContain("RRULE:FREQ=WEEKLY;COUNT=3");
      expect(invites[0].ics).toContain("BEGIN:VALARM");
      await expect(page.locator('[data-slot="toast-title"]').first()).toContainText("已加入日历");
    });

    /**
     * 无限滚动续页 + 「加载更多」兜底按钮（4.9，2026-10-09）。
     *
     * 此前列表桩恒 `next: null`，这枚按钮与底部哨兵**一条用例都没覆盖**——而我实测把
     * 「后台又抓进来一批」的自动刷新改坏时，行数一次都不涨、界面全绿（哨兵观察的是被
     * 卸载重建的旧节点）。故这里给桩加**分页能力**，锁两条：
     *   ① 哨兵进视口 → 自动续页（不点按钮行数就涨）；
     *   ② 加载中那枚按钮的**盒子一格不动**（旧实现条件插入 Spinner：78 → 98px、居中后
     *      x 左跳 10px，配上 `transition-all` + `disabled:opacity-50` 就是用户报的
     *      「深黑与浅灰同屏叠加」）。
     * ⚠ 不断言具体页数/行数：视口高度决定自动续几页，那是布局的函数，不是契约。
     */
    test("列表：哨兵自动续页 + 「加载更多」按钮盒子在加载态不动", async ({ page }) => {
      const many = [
        ...MAIL_LIST,
        ...Array.from({ length: 25 }, (_, i) =>
          mailItem({
            messageId: `mid:page${i}@test.local`,
            date: `2026-09-2${i % 9}T0${i % 9}:00:00.000Z`,
            subject: `分页样本 ${i + 1}`,
            fromAddr: "page@example.com",
            fromName: "分页",
          }),
        ),
      ];
      const calls = {
        flags: [] as unknown[],
        send: [] as unknown[],
        delete: [] as unknown[],
        listStore: many,
        pageSize: 3,
        listDelayMs: 400,
      };
      await stubMailApi(page, calls);
      // ⚠ 必须在打桩**之后**换：`stubMailApi` 自己会把 `calls.listStore` 重置成 MAIL_LIST
      calls.listStore = many;
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      const rows = page.locator('[data-slot="mail-list"] > li');
      const more = page.locator('[data-slot="mail-load-more"]');
      await expect(rows.first()).toBeVisible();

      // ① 自动续页：首屏只取一页（3 条），哨兵落在视口余量里 → 行数自己涨过第一页
      const pageOne = 3;
      await expect
        .poll(async () => rows.count(), { message: "哨兵进视口应自动续页（不点按钮）" })
        .toBeGreaterThan(pageOne);
      // 30 条 ÷ 3 一页，自动续页永远吃不完（哨兵会被新行推出余量）→ 兜底按钮必须在
      await expect(more).toBeVisible();

      // ② 按钮盒子稳定：加载态与空闲态逐像素同框
      const idleBox = (await more.boundingBox())!;
      const before = await rows.count();
      await more.click();
      await expect(more).toHaveAttribute("aria-busy", "true");
      const busyBox = (await more.boundingBox())!;
      expect(Math.abs(busyBox.x - idleBox.x), "加载态按钮不许位移（旧实现 x 左跳 10px）").toBeLessThanOrEqual(1);
      expect(Math.abs(busyBox.width - idleBox.width), "加载态按钮不许变形（旧实现宽 78→98px）").toBeLessThanOrEqual(1);
      await expect(more).not.toHaveAttribute("aria-busy", "true");
      await expect.poll(async () => rows.count(), { message: "点按钮必须真的续上一页" }).toBeGreaterThan(before);
    });

    /**
     * 默认 tab = 全部，且 tab 落进 URL（2026-10-10 第七轮用户定稿）。
     *
     * 用户原话：①「进入『邮件』页面时显示的默认 tab 应该是『全部』」；
     * ②「刷新页面后不应该将 tab 重置为默认 tab」。
     * 实现：`view` 状态从 `?view=` 读初值、切换时用原生 `history.replaceState` 写回
     * （不用 `router.replace`——那会让 App Router 为一个只差查询串的 URL 去取一次 RSC）。
     */
    test("默认 tab = 全部；切 tab 写进 URL，刷新后不回到默认", async ({ page }) => {
      const calls = { flags: [] as unknown[], send: [], delete: [] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      const rows = page.locator('[data-slot="mail-list"] > li');
      const activeTab = () =>
        page.locator('[aria-label="切换邮件视图"] [role="tab"][aria-selected="true"]');

      await gotoReady(page, "/mail");
      // ① 默认 = 全部（5 行，含 s01 那封发件），URL 不带 view 参数
      await expect(rows).toHaveCount(5);
      await expect(activeTab()).toHaveText("全部");
      expect(new URL(page.url()).searchParams.get("view")).toBeNull();

      // ② 切到「发件」：URL 变成 ?view=sent（地址栏可分享、可刷新）
      await page.getByRole("tab", { name: "发件", exact: true }).click();
      await expect(rows).toHaveCount(1);
      await expect.poll(() => new URL(page.url()).searchParams.get("view")).toBe("sent");
      await expect(activeTab()).toHaveText("发件");

      // ③ 刷新：仍是「发件」（不被重置回默认）
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(rows).toHaveCount(1);
      await expect(activeTab()).toHaveText("发件");

      // ④ 手改 URL 成非法值：回落到默认「全部」而不是空白列表
      await gotoReady(page, "/mail?view=nonsense");
      await expect(rows).toHaveCount(5);
      await expect(activeTab()).toHaveText("全部");

      // ⑤ 切回「全部」时参数清掉（默认 tab 不进 URL，地址栏保持干净）
      await page.getByRole("tab", { name: "发件", exact: true }).click();
      await page.getByRole("tab", { name: "全部", exact: true }).click();
      await expect.poll(() => new URL(page.url()).searchParams.get("view")).toBeNull();
    });

    /**
     * 两个「本行操作」入口的**形状契约**（2026-10-10 第七轮用户定稿）：
     * ① 列表悬浮操作条里也要有「标为垃圾」（此前只有详情页有）；
     * ② 两处的四个整理动作**顺序一致**：加星标 → 标为未读/已读 → 标为垃圾 → 删除；
     * ③ 没有 INBOX 副本的行（发件 / 垃圾）不渲染「标为已读/未读」——「未读」只针对
     *    正常收件箱（用户定稿：「垃圾邮件不需要已读/未读的概念」）。
     * 断言取 `aria-label` 序列（行为契约），不锁图标与像素。
     */
    test("列表悬浮条与详情工具栏：动作齐全、顺序一致、无已读语义的行不给已读动作", async ({ page }) => {
      const calls = { flags: [] as unknown[], send: [], delete: [] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      const rows = page.locator('[data-slot="mail-list"] > li');
      const labels = (loc: ReturnType<typeof page.locator>) =>
        loc.evaluateAll((els) =>
          els
            .map((el) => el.getAttribute("aria-label") ?? "")
            // 「选择」是模式开关、不属于四个整理动作；分隔线不是按钮
            .filter((l) => l && l !== "选择"),
        );

      // ① 有 INBOX 副本的**已读**行（w03「HTML Newsletter」，索引 1）：四个动作，
      //    顺序 = 加星标 / 标为未读 / 标为垃圾 / 删除。
      //    ⚠ 按钮文案是**要做的动作**：已读行显示「标为未读」。这里刻意用已读那封——
      //    未读的邮件一打开就会被「打开即标已读」改写状态，不适合做顺序断言。
      const inboxRow = rows.nth(1);
      await inboxRow.locator("[data-mail-row]").hover();
      await expect(inboxRow.locator('[data-slot="mail-row-actions"]')).toBeVisible();
      expect(await labels(inboxRow.locator('[data-slot="mail-row-actions"] button'))).toEqual([
        "加星标",
        "标为未读",
        "标为垃圾",
        "删除",
      ]);

      // ② 详情页工具栏：同样四个动作、同样顺序（后面还跟着转发 / 回复，不在本断言范围）
      await inboxRow.locator("[data-mail-row]").click();
      await expect(page).toHaveURL(/\/mail\/message\//);
      const detailBar = page.locator('[data-slot="message-actions"]');
      // ⚠ 工具栏要点开邮件之后才渲染，而 `evaluateAll` 不自动重试——不等它出现就会读到空集
      await expect(detailBar.getByRole("button", { name: "更多" })).toBeVisible();
      const detailLabels = await labels(detailBar.locator("button"));
      expect(
        detailLabels.filter((l) => ["加星标", "取消星标", "标为未读", "标为已读", "标为垃圾", "删除"].includes(l)),
      ).toEqual(["加星标", "标为未读", "标为垃圾", "删除"]);

      // ③ 发件行（副本只在「已发送」= 没有 INBOX 副本）：不给「标为已读/未读」
      await gotoReady(page, "/mail");
      const sentRow = page.locator('[data-slot="mail-list"] > li').nth(4); // s01
      await expect(sentRow).toContainText("张老师");
      await sentRow.locator("[data-mail-row]").hover();
      expect(await labels(sentRow.locator('[data-slot="mail-row-actions"] button'))).toEqual([
        "加星标",
        "标为垃圾",
        "删除",
      ]);
      // 详情页同样不给
      await sentRow.locator("[data-mail-row]").click();
      await expect(page).toHaveURL(/\/mail\/message\//);
      const sentDetailLabels = await labels(page.locator('[data-slot="message-actions"] button'));
      expect(sentDetailLabels).not.toContain("标为未读");
      expect(sentDetailLabels).not.toContain("标为已读");
    });

    /**
     * 列表 ↔ 详情**双向**状态同步（2026-10-10 第七轮用户报障）。
     *
     * 用户原话：「在邮件列表的悬浮操作条中点击『标为未读』后，悬浮操作条中的『标为未读』会
     * 转变成『标为已读』，但是邮件查看页面的工具栏中并没有同步变化。其他几个操作也存在同样
     * 问题」——根因是列表行内操作只改自己的 state、从不广播（详情 → 列表那条早已有）。
     *
     * ⚠ 星标用「互相同步」验证，**「标为未读」不在这条路上**（2026-10-10 第十轮用户指定：
     *   在列表里对正看着的那封标未读 → 改完状态**退出查看**，与详情页自己那枚同规则，
     *   故它只能作为「退出」契约来验，见本用例 ③）。
     */
    test("状态互相同步：列表悬浮条改状态，右侧详情工具栏立即跟随（反之亦然）", async ({ page }) => {
      const calls = { flags: [] as unknown[], send: [], delete: [] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      const rows = page.locator('[data-slot="mail-list"] > li');
      const detailBar = page.locator('[data-slot="message-actions"]');
      // 打开 w03（已读那封，索引 1）——宽屏下左右两栏同时可见。
      // ⚠ 用已读那封：未读的邮件一打开就被「打开即标已读」写掉，状态断言会打架
      const row = rows.nth(1);
      await row.locator("[data-mail-row]").click();
      await expect(page).toHaveURL(/\/mail\/message\//);
      // 按钮文案是**要做的动作**：已读 → 「标为未读」（两侧此时一致）
      await expect(detailBar).toBeVisible();
      await expect(detailBar.getByRole("button", { name: "标为未读", exact: true })).toBeVisible();
      await expect(row.getByRole("button", { name: "标为未读", exact: true })).toBeVisible();

      // ① 列表悬浮条加星标 → 详情工具栏的星标按钮进入按下态、文案变「取消星标」
      await row.getByRole("button", { name: "加星标", exact: true }).click();
      await expect(detailBar.getByRole("button", { name: "取消星标", exact: true })).toHaveAttribute(
        "aria-pressed",
        "true",
      );

      // ② 反方向：详情页点「取消星标」→ 列表悬浮条跟着回到「加星标」（未按下）
      await detailBar.getByRole("button", { name: "取消星标", exact: true }).click();
      await row.locator("[data-mail-row]").hover();
      await expect(row.getByRole("button", { name: "加星标", exact: true })).toHaveAttribute(
        "aria-pressed",
        "false",
      );

      // ③ 列表悬浮条点「标为未读」→ 该封变未读**并退出查看**（用户 2026-10-10 第十轮指定：
      //    停留在读信页等于当场推翻刚标下去的未读，「标为未读」就等于无效）。
      //    留在列表上才看得到操作结果——该行翻成「标为已读」（未读态）。
      await row.getByRole("button", { name: "标为未读", exact: true }).click();
      await expect(page).toHaveURL(/\/mail(\?[^/]*)?$/);
      await expect(detailBar).toHaveCount(0);
      await row.locator("[data-mail-row]").hover();
      await expect(row.getByRole("button", { name: "标为已读", exact: true })).toBeVisible();
    });

    /**
     * 「垃圾」tab（2026-10-08 用户要求新增）。
     * 契约：① 文件夹路径**由服务端探测**（`GET /folders` 的 `specialUse = \Junk`），前端
     * 只按账号拼 `folder=<账号>|<路径>`；② 只有**在同步白名单里**的垃圾文件夹才查得到，
     * 没同步时必须说清原因（否则「垃圾」页永远空白且没有解释）。
     */
    test("「垃圾」tab：按账号探测 \\Junk 后按文件夹筛；未同步时说明原因", async ({ page }) => {
      const calls = {
        flags: [] as unknown[],
        send: [],
        delete: [] as unknown[],
        junkSynced: true,
        junkFolderItems: true,
      };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      const listRequests: string[] = [];
      page.on("request", (r) => {
        if (r.url().includes("/api/mail/messages")) listRequests.push(decodeURIComponent(r.url()));
      });

      await gotoReady(page, "/mail");
      await page.getByRole("tab", { name: "垃圾", exact: true }).click();
      const rows = page.locator('[data-slot="mail-list"] > li');
      await expect(rows).toHaveCount(1);
      await expect(rows.first()).toContainText("中奖通知");
      // 请求带上了「账号|路径」——账号维度不能丢（多账号下各自探测各自的垃圾文件夹）
      expect(listRequests.some((u) => u.includes("folder=acc1|垃圾邮件"))).toBe(true);

      // 垃圾行**也有**已读/未读（2026-10-10 第九轮用户定稿「对齐协议」：协议上 `\Seen` 属于
      // **副本**，垃圾箱里那份也有自己的状态）——行内动作与收件行**逐字同序**，只多不少：
      // 选择 | 加星标 | 标为已读 | 移出垃圾 | 删除
      // ⚠ 这一格是「移出垃圾」不是「标为垃圾」（2026-10-10 用户要求）：这封只在垃圾夹里，
      //   再给「标为垃圾」是空操作。判据是**副本位置**（见 lib/mail/kind.ts 的 isJunkOnly），
      //   不是"当前 tab"。
      await rows.first().locator("[data-mail-row]").hover();
      await expect(rows.first().locator('[data-slot="mail-row-actions"]')).toBeVisible();
      expect(
        await rows
          .first()
          .locator('[data-slot="mail-row-actions"] button')
          .evaluateAll((els) => els.map((el) => el.getAttribute("aria-label"))),
      ).toEqual(["选择", "加星标", "标为已读", "移出垃圾", "删除"]);

      /**
       * 「未读」在「垃圾」tab 里是**就地筛选**（2026-10-10 第九轮用户定稿）：筛的是垃圾箱里
       * 未读的那几封，而**开关上不显示数字**——那个数字永远是收件箱未读，摆在旁边就又成了
       * 第六轮那个「数字说 2、点开列出别的」的自相矛盾。
       * 判据取「先在收件里打开 → 进垃圾看生效值」这条链（开关状态本身保留 = 与「发件 /
       * 草稿」同一套规则）：只有生效值真的参与查询，「带 filter=unseen 且仍有 1 行」才成立。
       * ⚠ 结果集本身由服务端判（webmail/test/folders.test.ts 锁定），这里锁的是前端把请求
       *   发对了没有 + 数字该不显示。
       */
      const unseenChip = page.getByRole("button", { name: "未读", exact: true });
      await page.getByRole("tab", { name: "收件", exact: true }).click();
      await unseenChip.click();
      await expect(unseenChip).toHaveAttribute("aria-pressed", "true");
      listRequests.length = 0; // 只看进「垃圾」之后发出的请求
      await page.getByRole("tab", { name: "垃圾", exact: true }).click();
      await expect(rows).toHaveCount(1);
      await expect(unseenChip).toBeEnabled();
      await expect(unseenChip).toHaveAttribute("aria-pressed", "true");
      expect(
        listRequests.some((u) => u.includes("filter=unseen")),
        "「垃圾」tab 的就地筛选必须带上 filter=unseen",
      ).toBe(true);
      await expect(
        page.locator('[data-slot="unseen-count"]'),
        "「垃圾」tab 不显示收件箱未读数字（那里筛的不是它）",
      ).toHaveCount(0);
      // 切回「收件」：开关状态本身保留（仍是开的），只是刚才那一次不生效
      await page.getByRole("tab", { name: "收件", exact: true }).click();
      await expect(unseenChip).toBeEnabled();
      await expect(unseenChip).toHaveAttribute("aria-pressed", "true");
      await unseenChip.click(); // 关掉，避免影响下面的断言

      // 垃圾不算入任何方向视图：切回「全部」时它不在
      await page.getByRole("tab", { name: "全部", exact: true }).click();
      await expect(page.locator('[data-slot="mail-list"] > li')).toHaveCount(5);

      // 文件夹存在但没进同步白名单：显示原因而不是「暂无邮件」
      calls.junkSynced = false;
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.getByRole("tab", { name: "垃圾", exact: true }).click();
      await expect(page.getByText(/「垃圾邮件」还不在同步范围里/)).toBeVisible();
      await expect(page.getByText("「垃圾」中暂无邮件")).toHaveCount(0);
    });

    /**
     * 「未读」按钮的两条新口径（2026-10-10 第九轮用户定稿）：
     * - 在「全部」里点它 → **落到「收件」tab** 再筛未读（结果集与「全部 ∩ 未读」完全相同——
     *   未读必然有收件箱副本，跳过去只是把 tab 名字说对）；
     * - 它的数字永远是**收件箱未读**：收件 / 全部 / 发件都显示，唯独「垃圾」tab 不显示。
     */
    test("「未读」按钮：在「全部」里落到「收件」tab；数字不在垃圾 tab 显示", async ({ page }) => {
      const calls = {
        flags: [] as unknown[],
        send: [],
        delete: [] as unknown[],
        junkSynced: true,
        junkFolderItems: true,
      };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);
      await gotoReady(page, "/mail");

      const rows = page.locator('[data-slot="mail-list"] > li');
      await expect(
        page.getByRole("tab", { name: "全部", exact: true }),
        "默认仍是「全部」",
      ).toHaveAttribute("aria-selected", "true");
      await expect(rows).toHaveCount(5);
      await expect(page.locator('[data-slot="unseen-count"]')).toHaveText("3");

      const unseenChip = page.getByRole("button", { name: "未读", exact: true });
      await unseenChip.click();
      // 落到「收件」：tab 选中 + URL 跟上 + 列表 = 收件 ∩ 未读 = 3（数字仍是那个数）
      await expect(page.getByRole("tab", { name: "收件", exact: true })).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await expect(rows).toHaveCount(3);
      expect(new URL(page.url()).searchParams.get("view")).toBe("received");
      await expect(page.locator('[data-slot="unseen-count"]')).toHaveText("3");

      // 「垃圾」tab：开关状态保留（仍是开的）但不显示数字——那里筛的是垃圾未读，不是这个数
      await page.getByRole("tab", { name: "垃圾", exact: true }).click();
      await expect(unseenChip).toBeEnabled();
      await expect(unseenChip).toHaveAttribute("aria-pressed", "true");
      await expect(page.locator('[data-slot="unseen-count"]')).toHaveCount(0);
    });

    /**
     * 「全部标为已读」的**作用域跟着 tab 走**（2026-10-10 第九轮用户定稿）：收件 / 全部 /
     * 发件只清收件箱，参数里不带 `folders`；「垃圾」tab 只清自己那批垃圾文件夹，把探测到的
     * `账号|路径` 一起发过去。
     *
     * ⚠ 服务端若忽略 `folders`，在「垃圾」tab 里点它就会把**整个收件箱**清掉——那条由
     * `webmail/test/write.test.ts` 的同名断言锁定（并已反向验证：忽略 folders 立刻变红）。
     * 这里锁的是前端把参数发对了没有。
     */
    test("「全部标为已读」：作用域跟着 tab（垃圾 tab 带上垃圾文件夹，其余不带）", async ({ page }) => {
      const calls = {
        flags: [] as unknown[],
        send: [],
        delete: [] as unknown[],
        markAllRead: [] as unknown[],
        junkSynced: true,
        junkFolderItems: true,
      };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);
      await gotoReady(page, "/mail");

      const markAll = page.getByRole("button", { name: "全部标为已读" });
      await page.getByRole("tab", { name: "收件", exact: true }).click();
      await expect(markAll, "收件箱有 3 封未读 → 可点").toBeEnabled();
      await markAll.click();
      await expect.poll(() => calls.markAllRead!.length).toBe(1);
      expect(
        (calls.markAllRead![0] as { folders?: string[] }).folders,
        "收件 / 全部只清收件箱 → 不带 folders",
      ).toEqual([]);

      await page.getByRole("tab", { name: "垃圾", exact: true }).click();
      await expect(
        markAll,
        "垃圾 tab 的启用判据是「当前列表里有未读行」（那封桩垃圾邮件正是未读的）",
      ).toBeEnabled();
      await markAll.click();
      await expect.poll(() => calls.markAllRead!.length).toBe(2);
      expect(
        (calls.markAllRead![1] as { folders?: string[] }).folders,
        "垃圾 tab 只清自己那批垃圾文件夹",
      ).toEqual(["acc1|垃圾邮件"]);
    });

    /**
     * 展开「快速回复」不应该让整个右栏变成可滚动的（2026-10-08 用户报）：
     * 正文是那一列里**唯一可伸缩**的项，多出来的高度由它让出（内部滚动），外层保持不滚。
     * 用例给一封超长正文的邮件（详情桩局部覆盖），断言展开后外层没有可滚动的余量。
     *
     * ⚠ **2026-10-14 改成「等动画落地再判」**（原写法直接量，实测在本机 HEAD 上也稳定
     *   变红：量到的是「快速回复」grid 轨道动画的中间帧，溢出值随帧数在 0～25px 之间乱跳，
     *   与代码改不改无关）。两处改动：
     *   · 视口加高到 1080：原 720 下面板只有 370px，正文早已触到 `min-h-[6rem]` 的地板，
     *     多出来的 66px 按设计**本来就该退回外层滚动**（见 message-view 的优先级③）——
     *     那种尺寸下「外层不滚」根本不可能成立，断言自然只能靠中间帧侥幸命中；
     *   · 展开后用 `expect.poll` 等稳定态（动画跑完自然会满足；真放不下会一路超时变红）。
     */
    test("快速回复：展开后由正文让出高度（正文内部滚动），外层不出现滚动", async ({ page }) => {
      const calls = { flags: [] as unknown[], send: [], delete: [] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      // 视口加高：让面板有真正的余量，「外层不滚」才是可判的（见上方注释）
      await page.setViewportSize({ width: 1280, height: 1080 });

      // 这封的正文足够长（远超右栏高度）：局部覆盖详情桩（/thread 仍走通用桩）。
      // ⚠ 必须自己拼响应，**不能 `route.fetch()` 再改**——`route.fetch()` 是绕过所有桩
      //   真发一次请求（E2E 环境里 webmaild 根本没起），拿不到通用桩的数据。
      await page.route("**/api/mail/message/*", async (route) => {
        if (route.request().url().endsWith("/thread")) return route.fallback();
        return route.fulfill({
          json: {
            ...mailItem({
              messageId: "mid:long@test.local",
              subject: "长正文邮件",
              fromAddr: "long@example.com",
              to: [{ name: "", address: "me@mail.example.cn" }],
            }),
            cc: [],
            refs: [],
            headers: [{ key: "From", line: "From: long@example.com" }],
            text: "",
            html: Array.from(
              { length: 40 },
              (_, i) => `<p>第 ${i + 1} 行长正文，用于把右栏高度占满。</p>`,
            ).join(""),
            remoteBlocked: 0,
            attachments: [],
          },
        });
      });

      await gotoReady(page, "/mail");
      await page.locator('[data-slot="mail-list"] > li').nth(0).locator("[data-mail-row]").click();
      await expect(page).toHaveURL(/\/mail\/message\//);
      const pane = page.locator('[data-slot="mail-pane-detail"] > div');
      const overflow = () =>
        pane.evaluate((el) => el.scrollHeight - el.clientHeight);

      expect(await overflow(), "展开前右栏就不该有滚动余量").toBeLessThanOrEqual(1);
      const bodyHeightBefore = (await page.locator(".mail-body").boundingBox())!.height;
      await page.getByRole("button", { name: "快速回复" }).click();
      await expect(page.locator('[data-slot="mail-quick-reply"]')).toHaveAttribute("data-open", "true");
      await expect(page.getByRole("button", { name: "发送" })).toBeVisible();
      // ⚠ 用 poll 等动画落地（见用例顶部注释）：直接量会量到中间帧
      await expect
        .poll(overflow, { message: "展开快速回复后右栏不该出现滚动" })
        .toBeLessThanOrEqual(1);
      const bodyHeightAfter = (await page.locator(".mail-body").boundingBox())!.height;
      expect(bodyHeightAfter, "正文应该变矮，把高度让给快速回复").toBeLessThan(bodyHeightBefore);
      // 正文自己是可以滚的（内容没被裁掉）
      const bodyScrolls = await page
        .locator(".mail-body")
        .evaluate((el) => el.scrollHeight - el.clientHeight);
      expect(bodyScrolls).toBeGreaterThan(0);
    });

    test("详情页：会话区块 + 上一封/下一封 + 页内快速回复", async ({ page }) => {
      const calls = { flags: [] as unknown[], send: [] as unknown[], delete: [] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      // 打开 w03（列表第 2 条；sessionStorage 列表序已写入）
      await page.locator('[data-slot="mail-list"] > li').nth(1).locator("[data-mail-row]").click();
      await expect(page).toHaveURL(/\/mail\/message\//);

      // 会话区块（4.7）：2 封，当前封带「当前」徽章且不跳转
      // ⚠ 2026-10-09 起 `data-slot="mail-thread"` 挂在**外层 section**（可折叠），行在
      //   `[data-slot="mail-thread-list"]` 里；且正文装不下时会话默认折叠 → 断言行之前先展开
      const thread = page.locator('[data-slot="mail-thread"]');
      const threadToggle = thread.locator('[data-slot="mail-thread-toggle"]');
      const threadList = thread.locator('[data-slot="mail-thread-list"]');
      await expect(thread).toBeVisible();
      // ⚠ 展开会话必须"点到为真为止"（2026-10-09 全量跑偶发红两次后定稿）：
      //   自动折叠的**复量**发生在挂载后 360ms（图片/字体迟到时首次量不到溢出），所以
      //   「读一眼 data-open 再决定点不点」会与它抢跑——读到 true 不点，随后被它收起来；
      //   读到 true 后连点两次，中间那一瞬间被它收起就会把状态点反。
      //   任何一次点击都会置 `threadTouched` ⇒ 自动折叠从此停手（effect 重跑直接 return，
      //   已排队的定时器被 cleanup 清掉），所以"先点一下定住、再点到展开"是与时序无关的写法。
      await threadToggle.click();
      for (let i = 0; i < 3 && (await thread.getAttribute("data-open")) !== "true"; i++) {
        await threadToggle.click();
      }
      await expect(thread).toHaveAttribute("data-open", "true");
      await expect(threadToggle).toHaveAttribute("aria-expanded", "true");
      await expect(threadList.locator("> li")).toHaveCount(2);
      await expect(thread.getByText("This week in research")).toBeVisible();
      const currentRow = thread.locator('[aria-current="true"]');
      await expect(currentRow).toContainText("当前");
      await expect(currentRow).toBeDisabled();

      // 折叠/滚动的契约（4.7，2026-10-09）：手动展开保底 ~3 行（120px）、列表自己滚；
      // 收起只剩标题行（28px）、列表被网格轨道压成 0
      await expect(threadToggle).toHaveAttribute("aria-expanded", "true");
      expect(
        (await thread.boundingBox())!.height,
        "手动展开后会话要保底 ~3 行（否则在空间紧张时点了像没反应）",
      ).toBeGreaterThanOrEqual(118);
      expect(await threadList.evaluate((el) => getComputedStyle(el).overflowY)).toBe("auto");
      await threadToggle.click();
      await expect(thread).toHaveAttribute("data-open", "false");
      await expect(threadToggle).toHaveAttribute("aria-expanded", "false");
      expect((await thread.boundingBox())!.height, "收起态只剩标题行").toBeLessThanOrEqual(40);
      // 收起的面板：整块被压平 + `inert`（键盘与读屏都进不去被折叠的内容）
      await expect(page.locator("#mail-thread-panel")).toHaveAttribute("inert", "");
      // ⚠ 量的是 **clientHeight（内容盒）而不是 getBoundingClientRect**（2026-10-09 全量跑连红
      //   两次后查清）：列表自己带 `border`，收起时内容盒为 0、但边框盒恒有 2px（上下各 1px
      //   边框），量边框盒永远等不到 0。另外点完立刻量会量到 300ms 轨道动画中途（实测 1px），
      //   所以用 poll 等稳态；容差 1px 是给分数布局取整留的（别写 `toBe(0)`）。
      await expect
        .poll(async () => threadList.evaluate((el) => el.clientHeight), {
          message: "收起后列表内容盒应当归零（等 300ms 轨道动画结束）",
        })
        .toBeLessThanOrEqual(1);
      await threadToggle.click();
      await expect(thread).toHaveAttribute("data-open", "true");

      // 上一封 / 下一封（按列表序：w04 ← w03 → w02）：**仅窄屏可见**——
      // 宽屏左栏就是列表，这两个按钮多余又占空间（2026-10-04 用户反馈），与「返回列表」同规则
      await expect(page.getByRole("link", { name: "上一封" })).toBeHidden();
      await expect(page.getByRole("link", { name: "下一封" })).toBeHidden();
      await page.setViewportSize({ width: 420, height: 900 });
      await expect(page.getByRole("link", { name: "上一封" })).toBeVisible();
      await expect(page.getByRole("link", { name: "下一封" })).toBeVisible();
      await page.setViewportSize({ width: 1280, height: 720 });

      // 页内快速回复（4.9）：**默认收起**（2026-10-06 用户要求），点标题行展开 → 续引用链发出
      const quick = page.locator('[data-slot="mail-quick-reply"]');
      await expect(quick).toHaveAttribute("data-open", "false");
      await quick.getByRole("button", { name: "快速回复" }).click();
      await expect(quick).toHaveAttribute("data-open", "true");
      await quick.locator("textarea").fill("收到，谢谢！");
      await quick.getByRole("button", { name: "发送" }).click();
      await expect.poll(() => calls.send.length).toBe(1);
      const sent = calls.send[0] as {
        accountId: string;
        to: string[];
        subject: string;
        inReplyTo?: string;
        references?: string[];
      };
      expect(sent.to).toEqual(["newsletter@example.com"]);
      expect(sent.subject).toBe("Re: HTML Newsletter");
      expect(sent.inReplyTo).toBe("<w03@test.local>");
      expect(sent.references).toContain("<w03@test.local>");
    });

    /**
     * 会话折叠的**空间优先级**（4.7，2026-10-09 用户要求）：
     *   ① 正文装不下 → 优先自动折叠会话（而不是让正文变滚动）；
     *   ② 展开会话后正文不够 → 先让会话收缩、列表内部滚；
     *   ③ 会话压到底还不够 → 才让正文也滚。
     *
     * 这里只锁**两端**（装得下必须展开 / 装不下必须折叠）与「窄屏不参与」——
     * 中间态（②）的连续收缩量测起来依赖字体与桩内容的像素，属于易碎断言，写在
     * MAIL-AGENT.md 4.7 里由人工取证（真实邮箱 940/1000/1060/1120 四档已量过）。
     */
    test("详情页：会话折叠优先于正文滚动（空间不够时先收会话）", async ({ page }) => {
      const calls = { flags: [] as unknown[], send: [] as unknown[], delete: [] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      // 视口在导航**之前**定好：自动折叠只收不放，先在大视口加载才能观察到"装得下就展开"
      await page.setViewportSize({ width: 1280, height: 1400 });
      await gotoReady(page, "/mail");
      await page.locator('[data-slot="mail-list"] > li').nth(1).locator("[data-mail-row]").click();
      await expect(page).toHaveURL(/\/mail\/message\//);

      const thread = page.locator('[data-slot="mail-thread"]');
      const threadToggle = thread.locator('[data-slot="mail-thread-toggle"]');
      const threadList = thread.locator('[data-slot="mail-thread-list"]');
      const body = page.locator(".mail-body");
      const bodyScrolls = () => body.evaluate((el) => el.scrollHeight - el.clientHeight);

      // ① 空间充裕：会话保持展开，正文完整（没有滚动条被让出来）
      await expect(thread).toHaveAttribute("data-open", "true");
      await expect(threadToggle).toHaveAttribute("aria-expanded", "true");
      expect(await bodyScrolls(), "展开态下正文不该在滚（规则①：会话优先折叠）").toBeLessThanOrEqual(1);

      // ①（触发）：把窗口压到正文无论如何装不下 → 会话自动折叠，正文拿回空间
      await page.setViewportSize({ width: 1280, height: 480 });
      await expect(thread).toHaveAttribute("data-open", "false");
      await expect(threadToggle).toHaveAttribute("aria-expanded", "false");
      expect((await thread.boundingBox())!.height, "自动折叠后只剩标题行").toBeLessThanOrEqual(40);

      // ②/③ 用户自己点开：会话保底 ~3 行、列表内部滚（正文是否还滚取决于窗口有多小）
      await threadToggle.click();
      await expect(thread).toHaveAttribute("data-open", "true");
      expect((await thread.boundingBox())!.height, "手动展开要保底 ~3 行").toBeGreaterThanOrEqual(118);
      expect(await threadList.evaluate((el) => getComputedStyle(el).overflowY)).toBe("auto");

      // 窄屏（<lg）：整页是文档流，没有"右栏高度"可让——不参与自动折叠，也不做嵌套滚动
      await page.setViewportSize({ width: 420, height: 900 });
      await page.reload();
      await page.waitForSelector('[data-slot="mail-thread"]');
      await expect(thread).toHaveAttribute("data-open", "true");
      expect(await threadList.evaluate((el) => getComputedStyle(el).overflowY)).toBe("visible");
    });

    test("回复/回复全部/转发：预填收件人、引用链、附件与「回复」的款式（同「写邮件」）", async ({ page }) => {
      const calls = { flags: [] as unknown[], send: [] as unknown[], delete: [] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      // 详情页：三个动作都在。「回复」是本页唯一带边框的、且放在**最右边**的主操作；
      // 「删除」无边框（2026-10 用户指定，勿改回）
      // ⚠ 判据必须是**边框颜色**而不是宽度：ghost 的边框宽度也是 1px，只是 transparent
      await gotoReady(page, "/mail");
      await page.locator('[data-slot="mail-list"] > li').nth(1).locator("[data-mail-row]").click();
      await expect(page).toHaveURL(/\/mail\/message\//);
      const bar = page.locator('[data-slot="message-actions"]');
      const reply = bar.getByRole("link", { name: "回复", exact: true });
      const forward = bar.getByRole("link", { name: "转发", exact: true });
      // 「回复全部」2026-10-07 起并进「回复」右侧的下拉（分裂按钮），不再是并排的链接
      const replyAll = bar.getByRole("button", { name: "回复全部", exact: true });
      const del = bar.getByRole("button", { name: "删除", exact: true });
      await expect(reply).toBeVisible();
      await expect(replyAll).toBeVisible();
      await expect(forward).toBeVisible();
      // 「回复」与「写邮件」**同款式**（2026-10-07 用户指定：「同等重要」）——判据是
      // 两者的背景 / 前景 / 高度逐项相等（此前「回复」是 outline 描边款）
      const styleOf = (el: Element) => {
        const s = getComputedStyle(el);
        return { bg: s.backgroundColor, color: s.color, height: s.height };
      };
      const replyStyle = await reply.evaluate(styleOf);
      const composeStyle = await page.getByRole("link", { name: "写邮件" }).evaluate(styleOf);
      expect(replyStyle.bg, "背景应与「写邮件」同色").toBe(composeStyle.bg);
      expect(replyStyle.color, "前景应与「写邮件」同色").toBe(composeStyle.color);
      expect(replyStyle.height, "高度应与「写邮件」一致").toBe(composeStyle.height);
      // 安静动作仍然是透明边框（ghost）
      const borderColor = (el: Element) => getComputedStyle(el).borderTopColor;
      expect(await forward.evaluate(borderColor)).toMatch(/rgba\(0, 0, 0, 0\)/);
      expect(await del.evaluate(borderColor)).toMatch(/rgba\(0, 0, 0, 0\)/);
      // 分裂按钮：两半共边（右半的左边 = 左半的右边），整体贴在最右缘；菜单展开见下
      const [replyBox, caretBox, delBox, forwardBox] = await Promise.all([
        reply.boundingBox(),
        replyAll.boundingBox(),
        del.boundingBox(),
        forward.boundingBox(),
      ]);
      expect(replyBox!.x).toBeGreaterThan(delBox!.x);
      expect(replyBox!.x).toBeGreaterThan(forwardBox!.x);
      expect(caretBox!.x, "caret 必须紧贴「回复」右缘（共边，中间不留缝）").toBe(
        replyBox!.x + replyBox!.width,
      );

      // caret 菜单里就是「回复全部」，点了走 ?all=1（原收件人 me@ 是自己 → 剔除；Cc 同口径）
      await replyAll.click();
      const replyMenu = page.locator('[data-slot="dropdown-menu-content"]');
      await expect(replyMenu.getByRole("menuitem", { name: "回复全部" })).toBeVisible();
      await replyMenu.getByRole("menuitem", { name: "回复全部" }).click();
      await expect(page).toHaveURL(/\/mail\/compose\?replyTo=.+&all=1(&from=[^&]*)?$/);
      await expect(page.locator("#mail-to")).toHaveValue("");
      await expect(
        page.locator("#mail-to").locator("..").locator('[data-slot="recipient-chip"]'),
        // 2026-10-29 第二轮：预填的收件人直接是不可拆的 chip（输入框只放“下一个地址”）
      ).toHaveCount(1);
      await expect(
        page.locator("#mail-to").locator("..").locator('[data-slot="recipient-chip"]').first(),
      ).toContainText("newsletter@example.com");
      // ⚠ 抄送行默认收起（2026-10-06 表单头重设计）：cc 为空时该行不渲染（不是隐藏）。
      //   展开后应仍为空（自己不进 Cc）——语义与旧断言一致，只是要先把行打开
      await expect(page.locator("#mail-cc")).toHaveCount(0);
      await page.getByRole("button", { name: "抄送", exact: true }).click();
      await expect(page.locator("#mail-cc")).toHaveValue("");

      // 收件人补全把「我的账号」排在最前（含 agent 信箱）
      await gotoReady(page, "/mail/compose");
      await page.locator("#mail-to").fill("me@");
      const suggestions = page.locator('[data-slot="recipient-suggestions"]');
      await expect(suggestions).toBeVisible();
      await expect(suggestions.getByRole("option").first()).toContainText("me@mail.example.cn");
      await expect(suggestions.getByRole("option").first()).toContainText("我的");

      // 转发：主题加 Fwd:、正文带引用头块、原附件随转发带走、不续引用链
      await gotoReady(page, "/mail/compose?forward=mid%3Aw03%40test.local");
      await expect(page.locator("#mail-subject")).toHaveValue("Fwd: HTML Newsletter");
      await expectBodyText(page, /-------- 转发邮件 --------/);
      await expectBodyText(page, /发件人: newsletter@example.com/);
      await expect(page.getByText("report.pdf")).toBeVisible();

      // ⚠ 这个 URL 是手写的、没带 `&from=`（生产里详情页的转发链接总会带）→ 按 2026-10-17
      //   的规则「入口没带账号就不预选发件人」，得自己挑一个才发得出去
      await pickSender(page, "me@mail.example.cn");
      await page.locator("#mail-to").fill("someone@example.org");
      await page.getByRole("button", { name: "发送" }).click();
      await expect.poll(() => calls.send.length).toBe(1);
      const sent = calls.send[0] as {
        attachments: { filename: string }[];
        inReplyTo?: string;
        references?: string[];
      };
      expect(sent.attachments.map((a) => a.filename)).toEqual(["report.pdf"]);
      expect(sent.inReplyTo).toBeUndefined();
      expect(sent.references).toBeUndefined();
    });

    test("写邮件：草稿自动保存到服务器（裸写邮件不找回旧草稿），发送后清除", async ({
      page,
    }) => {
      const calls = {
        flags: [],
        send: [] as unknown[],
        delete: [],
        drafts: [] as unknown[],
        draftQueries: [] as string[],
      };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail/compose");
      await page.locator("#mail-to").fill("draft@example.org");
      await page.locator("#mail-subject").fill("草稿主题");
      // 500ms 防抖后落盘（服务器端草稿，2026-10-06：首次保存 POST 创建，之后 PUT 整体替换）
      await expect.poll(() => calls.drafts.length).toBeGreaterThan(0);
      expect(calls.drafts[0]).toMatchObject({
        method: "POST",
        body: expect.objectContaining({ subject: "草稿主题", to: "draft@example.org" }),
      });
      // 草稿状态带相对时间（2026-10-06 用户定稿：「草稿自动保存于 X 秒/分钟前」，5s 一跳）——
      // 刚落盘必然落在「秒」档
      await expect(page.locator('[data-slot="mail-draft-status"]')).toHaveText(
        /草稿自动保存于 \d+ 秒前/,
      );
      // ⚠ 2026-10-17 定稿（用户报障「点击『写邮件』时似乎会默认跳转到一个已有草稿的写邮件
      //   页面」）：裸「写邮件」**一次都不许按归属键问草稿**——旧写法 `kind=new&kindRef=`
      //   问的是"最近更新的一封**新建**草稿"，而新建草稿的归属键是全局共用的一格，于是
      //   草稿箱里任何一封（几小时前甚至几年前的）都可能被塞进表单。详见下一条用例。
      //   这里仍然钉住"不再拉整箱"这条老契约（写信页是高频入口）。
      expect(
        calls.draftQueries.filter((q) => q.includes("kind=new")),
        "裸写邮件不该按归属键找回旧草稿",
      ).toHaveLength(0);

      // 发送时带上草稿 id（webmaild 发送成功后删除草稿）
      await page.locator("#mail-body").fill("草稿正文");
      // 发件人要显式选（裸「写邮件」不预选，见下方「默认发件人」用例）
      await pickSender(page, "me@mail.example.cn");
      await page.getByRole("button", { name: "发送" }).click();
      await expect(page).toHaveURL(/\/mail(\?[^/]*)?$/); // ⚠ tab 落进 URL 后可能带 ?view=…
      await expect.poll(() => calls.send.length).toBe(1);
      expect((calls.send[0] as { draftId?: string }).draftId).toBe("draft-1");

      // 再回写信页：草稿仍在桩里（发送由服务端删，前端不再动它）——它必须**不**回流到表单。
      // 这一条同时覆盖"刷新后恢复草稿"的旧契约被撤掉（2026-10-17）：新写信一律空白。
      await gotoReady(page, "/mail/compose");
      await expect(page.locator("#mail-to")).toHaveValue("");
      await expect(page.locator("#mail-subject")).toHaveValue("");
      await expectBodyText(page, "");
    });

    /**
     * 2026-10-29 用户定稿：「把草稿的自动保存规则改成只有主题或内容不为空的情况下才
     * 保存，否则不保存」。
     *
     * 旧行为：`to/cc/bcc/subject/body` **全空**才不存 —— 于是在左栏点个联系人（只填了
     * 收件人）就会在草稿箱里多出一封空壳，回过头还得手动清。
     * 新契约：判空只看**主题与正文**；两者都没内容就不创建（已有草稿被清空则照旧删除）。
     */
    test("写邮件：只填收件人不产生草稿，主题或正文有内容才保存", async ({ page }) => {
      const calls = {
        flags: [],
        send: [] as unknown[],
        delete: [] as unknown[],
        drafts: [] as unknown[],
      };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail/compose");
      // 只填收件人 + 失焦（触发一轮自动保存判定）：不该落盘
      await page.locator("#mail-to").fill("only-to@example.org");
      await page.locator("#mail-subject").click();
      await page.waitForTimeout(1500); // 防抖 500ms，留两轮余量
      expect(calls.drafts, "只填收件人时不该创建草稿").toHaveLength(0);

      // 有主题 → 照常保存（收件人一起带上）
      await page.locator("#mail-subject").fill("有主题了");
      await expect.poll(() => calls.drafts.length).toBeGreaterThan(0);
      expect(calls.drafts[0]).toMatchObject({
        method: "POST",
        body: expect.objectContaining({ subject: "有主题了", to: "only-to@example.org" }),
      });
    });

    /**
     * 2026-10-17 用户报障：「当前在点击『写邮件』时似乎会默认跳转到一个已有草稿的
     * 写邮件页面？这样似乎并不合理吧」。
     *
     * 旧行为：裸「写邮件」用归属键 `kind=new&kindRef=` 去问"最近更新的一封**新建**草稿"，
     * 而新建草稿没有原信可挂、归属键是**全局共用**的一格 → 草稿箱里任何一封新建草稿
     * （实测命中过一封 5 小时前的 test，草稿箱里还有上百封更早的）都可能被塞进表单，
     * 连底栏都显示「草稿自动保存于 5 小时前」。
     *
     * 新契约：**只有"明确归属"的草稿才自动恢复** —— 草稿箱点进来（`?draft=<id>`）、
     * 回复 / 转发同一原信（归属键非空）；裸「写邮件」= 新邮件 = 空白，没写完的新邮件
     * 由自动保存留在「草稿」tab 里（点进去接着写）。
     * ⚠ 旧行为还是数据安全问题：写邮件 → 直接点「发送」，发出去的是那封旧草稿的收件人
     *   与正文，而用户以为自己写的是一封新邮件。
     */
    test("写邮件：裸「写邮件」不找回草稿箱里的新建草稿（2026-10-17 报障）", async ({
      page,
    }) => {
      const calls = {
        flags: [],
        send: [] as unknown[],
        delete: [],
        drafts: [] as unknown[],
        draftQueries: [] as string[],
      };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      // 预置一封新建草稿（就是当初会被塞回表单的那种；页面内 fetch 走桩）
      const presetId = await page.evaluate(async () => {
        const r = await fetch("/api/mail/drafts", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            kind: "new",
            kindRef: "",
            accountId: "acc1",
            to: "old@example.org",
            subject: "旧草稿主题",
            body: "旧草稿正文",
          }),
        });
        return ((await r.json()) as { id: string }).id;
      });

      await gotoReady(page, "/mail/compose");
      await expect(page.locator("#mail-to")).toHaveValue("");
      await expect(page.locator("#mail-subject")).toHaveValue("");
      await expectBodyText(page, "");

      // 输入照常自动保存——用这次落盘当"挂载期早已过去"的时间界（500ms 防抖远晚于
      // 挂载时的找回请求），此后再断言"旧草稿没进来"就不会是抢先跑空的假绿。
      // ⚠ 判据是 POST **≥ 2 笔**（开头预置那封 + 本次自动保存），不是"有 POST"——
      //   预置那笔早就把后者变永真，那样后面的断言会在落盘之前就跑。
      // ⚠ 2026-10-29 起草稿只在**主题或正文**有内容时保存：这里用正文触发，主题留空
      //   （这正好也是下面「主题没被旧草稿填上」的断言所需）。
      await page.locator("#mail-to").fill("new@example.org");
      await page.locator("#mail-body").fill("新的正文");
      await expect
        .poll(() => calls.drafts.filter((c) => (c as { method?: string }).method === "POST").length)
        .toBeGreaterThan(1);
      expect(
        calls.drafts.filter((c) => (c as { method?: string }).method === "GET"),
        "不该按 id 去取那封旧草稿（旧逻辑的第二步）",
      ).toHaveLength(0);
      expect(
        calls.draftQueries.filter((q) => q.includes("kind=new")),
        "裸写邮件不该问「最近的新建草稿」",
      ).toHaveLength(0);
      // 旧逻辑下这两个会被旧草稿填上（主题「旧草稿主题」、正文「旧草稿正文」），
      // 我只写了收件人 + 一句新正文
      await expect(page.locator("#mail-subject")).toHaveValue("");
      await expectBodyText(page, "新的正文");
      // 还没选发件人 = 这封信还没有归属（2026-10-17 起入口不带账号就不预选）：草稿照存
      // （写一半不丢、能在「草稿」tab 里找到），只是 accountId 是空串——服务端镜像跳过它
      // （`draft-mirror` 的 !row.account_id 守卫），选好发件人后的下一次保存会带上归属。
      // ⚠ 取**最后一笔** POST：本用例开头预置那封草稿也是 POST（accountId=acc1），别拿错。
      const autoSaved = calls.drafts
        .filter((c) => (c as { method?: string }).method === "POST")
        .at(-1) as { body: { accountId?: string; to?: string } };
      expect(autoSaved.body).toMatchObject({ accountId: "", to: "new@example.org" });
      // 发送按钮灰着：发件人是「以谁的身份发信」，不能替你猜
      await expect(page.getByRole("button", { name: "发送" })).toBeDisabled();

      // 反向验证：显式入口（草稿箱点进来 = `?draft=<id>`）**仍然**恢复内容——
      // 别把"不找回"做成"恢复整个失效"
      await gotoReady(page, `/mail/compose?draft=${presetId}`);
      await expect(page.locator("#mail-subject")).toHaveValue("旧草稿主题");
      await expect(
        page.locator("#mail-to").locator("..").locator('[data-slot="recipient-chip"]').first(),
      ).toContainText("old@example.org");
      await expectBodyText(page, "旧草稿正文");
    });

    /**
     * 归属键的正面用法（2026-10-10 建，2026-10-17 收窄后**唯一**保留的自动恢复）：
     * 回复 / 转发挂在**一封具体的原信**上（kind=reply/forward + kindRef=原信 id），
     * 「写一半离开，再从同一邮件点回复」应当接着写——MAIL-AGENT.md 4.9 的归属键语义。
     * ⚠ 与上一条的区别只在"有没有原信可挂"：有 → 找回；没有（新建）→ 空白。
     */
    test("写邮件：回复同一封原信能接着写（归属键找回）", async ({ page }) => {
      const calls = {
        flags: [],
        send: [] as unknown[],
        delete: [],
        drafts: [] as unknown[],
        draftQueries: [] as string[],
      };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail/compose?replyTo=mid%3Aw03%40test.local");
      await page.locator("#mail-body").fill("半截回复");
      await expect.poll(() => calls.drafts.length).toBeGreaterThan(0);
      expect(calls.drafts[0]).toMatchObject({
        method: "POST",
        body: expect.objectContaining({
          kind: "reply",
          kindRef: "mid:w03@test.local",
          body: "半截回复",
        }),
      });

      // 离开写信页再回来（同一原信）→ 按归属键找回那一封
      await gotoReady(page, "/mail");
      await gotoReady(page, "/mail/compose?replyTo=mid%3Aw03%40test.local");
      await expectBodyText(page, "半截回复");
      expect(
        calls.draftQueries.some((q) => q.includes("kind=reply") && q.includes("kindRef=")),
        "回复要按归属键找回同一原信的那封",
      ).toBe(true);
    });

    test("草稿箱：tab 显示服务器草稿 → 点击进入编辑 → 行内删除", async ({ page }) => {
      const calls = { flags: [], send: [], delete: [], drafts: [] as unknown[] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      // 预置一封草稿（页面内 fetch 走桩；page.request 不受 page.route 拦截）
      await page.evaluate(() =>
        fetch("/api/mail/drafts", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            kind: "new",
            accountId: "acc1",
            to: "a@b.example",
            subject: "草稿一",
            body: "半截正文",
          }),
        }),
      );

      await gotoReady(page, "/mail");
      await page.getByRole("tab", { name: "草稿", exact: true }).click();
      const rows = page.locator('[data-slot="mail-draft-list"] > li');
      await expect(rows).toHaveCount(1);
      await expect(rows.first()).toContainText("a@b.example");
      await expect(rows.first()).toContainText("草稿一");

      // 点击进入编辑：草稿内容恢复到写信表单
      await rows.first().locator("[data-mail-row]").click();
      await expect(page).toHaveURL(/\/mail\/compose\?draft=draft-1/);
      await expect(
        page.locator("#mail-to").locator("..").locator('[data-slot="recipient-chip"]').first(),
      ).toContainText("a@b.example");
      await expect(page.locator("#mail-subject")).toHaveValue("草稿一");
      await expectBodyText(page, "半截正文");

      // 返回邮箱 → 草稿箱 → 行内删除（ConfirmDialog 确认；不用原生 confirm）
      await page.getByRole("link", { name: "返回邮箱" }).click();
      await expect(page).toHaveURL(/\/mail(\?[^/]*)?$/); // ⚠ tab 落进 URL 后可能带 ?view=…
      await page.getByRole("tab", { name: "草稿", exact: true }).click();
      await rows.first().hover();
      await page.getByRole("button", { name: "删除草稿" }).click();
      await page
        .locator('[data-slot="confirm-dialog"]')
        .getByRole("button", { name: "删除草稿" })
        .click();
      await expect(rows).toHaveCount(0);
      await expect(page.getByText("暂无草稿")).toBeVisible();
    });

    /**
     * 草稿箱的**账号归属与账号筛选**（2026-10-10 用户报：「『邮件列表』中选择『草稿』，
     * 似乎这里的草稿不区分所属账户？用户体验太混乱」）。
     *
     * 起因：草稿的数据源是 `GET /drafts`（webmaild 本地表，一次把所有账号的草稿全给），
     * 旧实现既不按工具栏选的账号筛、行上也不标归属 —— 明明选着某个账号，列表里却混着
     * 另一个账号的草稿，而且看不出哪封是谁的（邮件列表那边至少有方向角标与底栏色点对照）。
     *
     * 契约：① 多账号时每行标出归属（色点 + 账号名）；② 工具栏选账号 = 只显示该账号的草稿，
     * 底栏「已加载 N 封」跟着变；③ 草稿箱不分页——列表还有下一页时也不出现「加载更多」。
     */
    /**
     * 草稿箱（2026-10-10 阶段 1 重做：**服务商的草稿文件夹是唯一事实源**）。
     *
     * 这次重做的直接起因是用户问「站内草稿和邮件服务商的草稿是两条渠道吗？……为什么不直接
     * 用服务商的草稿文件夹」——旧设计确实荒谬：**手机写的草稿会以"邮件"身份出现在「全部」
     * 里，站内「草稿」tab 里反而没有它**。现在两个方向合成一条：
     * - 服务商草稿文件夹里的（手机/网页端写的）也进站内草稿箱，行上如实标「内容未读取」，
     *   点开时才去服务器抓原文解析（列表只用 IMAP envelope）；
     * - 30 天前的旧草稿收进「更早的草稿」折叠区（数据一封不少，只是不糊住当前在写的）。
     */
    test("草稿箱：服务器草稿（未读正文）如实标注、旧草稿折叠、打开时按 id 取单封", async ({ page }) => {
      const calls = {
        flags: [],
        send: [],
        delete: [],
        drafts: [] as unknown[],
        draftQueries: [] as string[],
        draftStore: undefined as Record<string, unknown>[] | undefined,
        deleteDraftOnSend: true,
      };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      // 塞两封"别的客户端写的"草稿：一封最近（正文还没读过）、一封 2019 年的
      const now = new Date().toISOString();
      calls.draftStore!.push(
        {
          id: "srv-new",
          kind: "new",
          kindRef: "",
          accountId: "acc1",
          to: "phone@example.com",
          cc: "",
          bcc: "",
          subject: "手机上写了一半",
          body: "",
          readReceipt: false,
          inReplyTo: "",
          references: [],
          createdAt: now,
          updatedAt: now,
          contentLoaded: false,
          attachments: [],
        },
        {
          id: "srv-old",
          kind: "new",
          kindRef: "",
          accountId: "acc1",
          to: "old@example.com",
          cc: "",
          bcc: "",
          subject: "2019 年的旧草稿",
          body: "",
          readReceipt: false,
          inReplyTo: "",
          references: [],
          createdAt: "2019-01-01T00:00:00.000Z",
          updatedAt: "2019-01-01T00:00:00.000Z",
          contentLoaded: false,
          attachments: [],
        },
      );

      await gotoReady(page, "/mail");
      await page.getByRole("tab", { name: "草稿", exact: true }).click();
      const rows = page.locator('[data-slot="mail-draft-list"] > li');
      await expect(rows).toHaveCount(1);
      // ⚠ 没读过正文 ≠ 没有正文：不能显示「（无正文）」
      await expect(rows.first()).toContainText("手机上写了一半");
      await expect(rows.first()).toContainText("内容未读取");
      await expect(rows.first()).not.toContainText("（无正文）");

      // 旧草稿在折叠区里（默认收起）
      const olderToggle = page.locator('[data-slot="drafts-older-toggle"]');
      await expect(olderToggle).toContainText("更早的草稿（1）");
      await expect(page.locator('[data-slot="mail-draft-list-older"]')).toHaveCount(0);
      await olderToggle.click();
      const olderRows = page.locator('[data-slot="mail-draft-list-older"] > li');
      await expect(olderRows).toHaveCount(1);
      await expect(olderRows.first()).toContainText("2019 年的旧草稿");

      // 草稿箱打开时**先出缓存、再去服务端对一遍**（两种读法各一次）
      expect(calls.draftQueries.some((q) => q.includes("refresh=1")), "草稿箱要带 refresh=1 去核对").toBe(true);

      // 工具栏「刷新」在草稿 tab 里必须刷**草稿**（`/drafts?refresh=1`），而不是去拉邮件列表
      // （旧实现调 `loadCurrent()`，按钮转一圈、草稿列表一动不动；2026-10-17 审计）
      const refreshCount = calls.draftQueries.filter((q) => q.includes("refresh=1")).length;
      await page.getByRole("button", { name: "刷新", exact: true }).click();
      await expect
        .poll(() => calls.draftQueries.filter((q) => q.includes("refresh=1")).length)
        .toBeGreaterThan(refreshCount);

      // 点开这封服务器草稿 → 写信页**按 id 取单封**（服务端此时才抓原文解析）
      await rows.first().locator("[data-mail-row]").click();
      await expect(page).toHaveURL(/\/mail\/compose\?draft=srv-new/);
      await expect
        .poll(() => calls.drafts?.some((c) => (c as { method?: string; id?: string }).method === "GET" && (c as { id?: string }).id === "srv-new"))
        .toBe(true);
      await expect(
        page.locator("#mail-to").locator("..").locator('[data-slot="recipient-chip"]').first(),
      ).toContainText("phone@example.com");
      await expect(page.locator("#mail-subject")).toHaveValue("手机上写了一半");

      // 从草稿发送：服务端删掉这封草稿，写信页广播 `mail:drafts-changed`——回到列表
      // 时这一行必须已经没了（旧实现只广播 `mail:sent`，发完信回来那封草稿还赖着）
      await page.getByRole("button", { name: "发送" }).click();
      await expect.poll(() => calls.send.length).toBe(1);
      await expect(page).toHaveURL(/\/mail(\?[^/]*)?$/);
      // 确认仍在草稿 tab（否则下面的 0 行是“根本没渲染草稿列表”的假绿）
      await expect(page.getByRole("tab", { name: "草稿", exact: true })).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await expect(rows, "发走的那封草稿不该还留在草稿箱").toHaveCount(0);
      await expect(page.locator('[data-slot="drafts-older-toggle"]')).toContainText("更早的草稿（1）");
    });

    /**
     * 草稿读取失败 ≠ 没有草稿（2026-10-17 审计）。
     *
     * 旧实现 `GET /drafts` 失败时 `setDrafts([])`——服务挂着时界面显示「暂无草稿」，
     * 用户会以为草稿被清空了。契约：错误态要说「读取失败」并给重试；重试成功后回到真实空态。
     */
    test("草稿箱读取失败：错误态 + 重试，不显示成「暂无草稿」", async ({ page }) => {
      const calls = {
        flags: [],
        send: [],
        delete: [],
        draftsError: 502 as number | undefined,
        draftQueries: [] as string[],
      };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      await page.getByRole("tab", { name: "草稿", exact: true }).click();
      await expect(page.getByText("草稿读取失败")).toBeVisible();
      await expect(page.getByText("暂无草稿")).toHaveCount(0);

      calls.draftsError = undefined;
      await page.getByRole("button", { name: "重试" }).click();
      await expect(page.getByText("暂无草稿")).toBeVisible();
    });

    test("草稿箱：每行标出账号，且跟随账号筛选", async ({ page }) => {
      // 邮件列表造长一点 + 分页：让「加载更多」在邮件视图里**确实存在**（否则下面那条
      // 「草稿箱没有加载更多」在游标为 null 时就是空转断言）
      const many = [
        ...MAIL_LIST,
        ...Array.from({ length: 25 }, (_, i) =>
          mailItem({
            messageId: `mid:draftpage${i}@test.local`,
            date: `2026-09-2${i % 9}T0${i % 9}:00:00.000Z`,
            subject: `分页样本 ${i + 1}`,
            fromAddr: "page@example.com",
            fromName: "分页",
          }),
        ),
      ];
      const calls = {
        flags: [],
        send: [],
        delete: [],
        drafts: [] as unknown[],
        listStore: many,
        pageSize: 3,
        listQueries: [] as string[],
      };
      await stubMailApi(page, calls);
      calls.listStore = many;
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      // 两个账号各一封草稿（页面内 fetch 走桩）
      for (const [accountId, to, subject] of [
        ["acc1", "a@b.example", "草稿一"],
        ["acc2", "c@d.example", "草稿二"],
      ]) {
        await page.evaluate(
          ([id, addr, subj]) =>
            fetch("/api/mail/drafts", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ kind: "new", accountId: id, to: addr, subject: subj, body: "半截正文" }),
            }),
          [accountId, to, subject],
        );
      }

      await gotoReady(page, "/mail");
      // 前提：邮件列表确实还有下一页（兜底按钮在），下面草稿箱那条断言才有意义
      const more = page.locator('[data-slot="mail-load-more"]');
      await expect(more).toBeVisible();
      await page.getByRole("tab", { name: "草稿", exact: true }).click();
      const rows = page.locator('[data-slot="mail-draft-list"] > li');
      await expect(rows).toHaveCount(2);
      // ① 每行标出归属：**色点 + title**，与邮件列表行同一套（不写可见的账号名——
      //    用户 2026-10-10 报「草稿 tab 里为什么包含账号的备注名？其他 tab 都不这样」）。
      //    判据取 title 与「行文本里没有账号名」两侧，锁住的就是「同形」这条契约。
      const marks = page.locator('[data-slot="draft-account"]');
      await expect(marks).toHaveCount(2);
      const titles = await marks.evaluateAll((els) => els.map((el) => el.getAttribute("title")));
      expect(titles.sort()).toEqual(["主账号", "学校"]);
      const rowText = (await rows.allInnerTexts()).join(" | ");
      expect(rowText).not.toContain("主账号");
      expect(rowText).not.toContain("学校");
      // ③ 草稿箱既不分页、也不该在后台继续拉邮件列表。
      //    ⚠ 这里**不能用 `toHaveCount(0)`**：它会重试，而旧实现下那枚按钮是"先出现、
      //      随后后台把剩下的页悄悄拉完又自己消失"——重试式断言恰好被这个副作用满足了
      //      （2026-10-10 实测踩中：第一帧 load-more=1，1.5 秒后变 0，断言绿）。
      //      故：取一次快照（不重试）+ 断言这段时间没有新的 /messages 请求。
      expect(await more.count(), "草稿箱下面不该有「加载更多」").toBe(0);
      const beforeQueries = calls.listQueries?.length ?? 0;
      await page.waitForTimeout(1200);
      expect(calls.listQueries?.length ?? 0, "停在草稿箱时不该继续拉邮件列表").toBe(beforeQueries);

      // ② 选「学校」→ 只剩它的那封，底栏统计跟着变
      await page.getByRole("button", { name: "按账号筛选" }).click();
      await page.getByRole("menuitem", { name: /学校/ }).click();
      await expect(rows).toHaveCount(1);
      await expect(rows.first()).toContainText("草稿二");
      await expect(rows.first()).not.toContainText("草稿一");
      await expect(page.locator('[data-slot="mail-list-stats"]')).toContainText("已加载 1 封");
    });

    test("账号管理：编辑账号（备注名/发件人姓名/连接字段回填），保存发出 PUT", async ({ page }) => {
      const calls = { flags: [], send: [], delete: [], accounts: [] as unknown[] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      await page.getByRole("button", { name: "账号", exact: true }).click();
      const dialog = page.locator('[data-slot="dialog-content"]');
      // 第一行的编辑按钮（aria-label 带邮箱）
      await page.getByRole("button", { name: "编辑账号 me@mail.example.cn" }).click();

      // 表单回填：备注名 / 连接字段来自账号摘要；发件人姓名与密码为空
      await expect(page.locator("#acct-name")).toHaveValue("主账号");
      await expect(page.locator("#acct-sender-name")).toHaveValue("");
      await expect(page.locator("#acct-email")).toHaveValue("me@mail.example.cn");
      await expect(page.locator("#acct-imap-host")).toHaveValue("imap.example.cn");
      await expect(page.locator("#acct-username")).toHaveValue("me@mail.example.cn");
      await expect(page.locator("#acct-password")).toHaveValue("");

      // 窗口结构（2026-10-10 用户报「编辑账号时窗口拉长，窗口样式没写好」）：标题栏与操作栏
      // 固定在窗口上、**只滚中段**。旧实现把 `overflow-y-auto` 挂在弹窗本身上 = 整窗一起滚：
      // 滚到底时标题被推到视口之外（标题/关闭按钮/「保存」都要靠滚动才够得着）。
      // ⚠ 断言不去写死"哪个元素是滚动容器"（那是实现细节）：先找出真正在滚的元素（谁滚不是
      //   重点），再断言**弹窗本身没有滚**、且标题与「保存」都还在视口里。
      const { scrollTop, popupScrolled } = await dialog.evaluate((el) => {
        const scroller =
          [el, ...el.querySelectorAll("*")].find(
            (n) =>
              ["auto", "scroll"].includes(getComputedStyle(n).overflowY) &&
              n.scrollHeight > n.clientHeight + 4,
          ) ?? el;
        scroller.scrollTop = scroller.scrollHeight;
        return { scrollTop: Math.round(scroller.scrollTop), popupScrolled: Math.round(el.scrollTop) > 0 };
      });
      expect(scrollTop, "表单比窗口高，应当有东西能滚（不然这条断言是空转）").toBeGreaterThan(0);
      expect(popupScrolled, "滚动必须发生在中段，不能是整个弹窗").toBe(false);
      await expect(dialog.locator('[data-slot="dialog-title"]')).toBeInViewport();
      await expect(dialog.getByRole("button", { name: "保存", exact: true })).toBeInViewport();

      // 改发件人姓名 → 保存（PUT；密码留空 = 不改，不下发）
      await page.locator("#acct-sender-name").fill("Shaoyuan Yu");
      await dialog.getByRole("button", { name: "保存", exact: true }).click();
      await expect.poll(() => calls.accounts.length).toBe(1);
      const put = calls.accounts[0] as {
        method: string;
        id: string;
        body: Record<string, unknown>;
      };
      expect(put.method).toBe("PUT");
      expect(put.id).toBe("acc1");
      expect(put.body.senderName).toBe("Shaoyuan Yu");
      expect(put.body.displayName).toBe("主账号");
      // 账号色（2026-10-10）：前端不再下发 color —— 编辑时由后端保留原色、新建时由后端按
      // 「第一个未被占用的色」分配（弹窗里的颜色选择器已整体移除）
      expect(put.body.color, "编辑不该带颜色：颜色由后端保留/分配").toBeUndefined();
      expect(put.body.password).toBeUndefined();
    });

    /**
     * 备注名可留空（2026-10-11 用户需求「有时我就希望账号以邮箱地址的形式显示」）。
     *
     * 以前后端把备注名当必填（`缺少显示名称`），想用邮箱显示的人只能把邮箱填进备注名里
     * （编辑表单里看着像自己起过名）。现在留空 = 没有备注名，**凡是显示账号名的位置
     * 一律退回邮箱地址**（`account-label.ts::accountName()`）。
     * 契约：① 底栏账号一览显示邮箱地址（旧实现是空白）；② 账号管理列表标题行就是邮箱、
     * 且**只出现一次**（副行不再把邮箱重复一遍）；③ 表单留空有提示、且原样下发空串。
     */
    test("账号没有备注名：底栏与账号列表都显示邮箱地址，留空可保存", async ({ page }) => {
      const calls = {
        flags: [] as unknown[],
        send: [] as unknown[],
        delete: [] as unknown[],
        accounts: [] as unknown[],
        accountStore: undefined as Record<string, unknown>[] | undefined,
      };
      await stubMailApi(page, calls);
      calls.accountStore![0].displayName = ""; // acc1 = 没有备注名
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      // ① 底栏账号一览：没有备注名 → 邮箱地址（旧实现在这里是一片空白）
      const legend = page.locator('[data-slot="mail-statusbar-accounts"]');
      await expect(legend).toContainText("me@mail.example.cn");
      // 对照组：有备注名的账号照旧显示备注名（证明不是「一律显示邮箱」）
      await expect(legend).toContainText("学校");

      // ② 账号管理列表：标题行是邮箱，且整行只出现一次（副行不再重复）
      await page.getByRole("button", { name: "账号", exact: true }).click();
      const dialog = page.locator('[data-slot="dialog-content"]');
      const rows = dialog.locator('[data-slot="account-list"] > li');
      await expect(rows).toHaveCount(2);
      const rowText = await rows.nth(0).innerText();
      expect(rowText).toContain("me@mail.example.cn");
      expect(
        rowText.split("me@mail.example.cn").length - 1,
        "没有备注名时邮箱只该占一行（标题行已经是它，副行别再来一遍）",
      ).toBe(1);

      // ③ 表单：备注名确实是空的 + 有「留空则显示邮箱地址」的提示；留空保存能原样下发
      await page.getByRole("button", { name: "编辑账号 me@mail.example.cn" }).click();
      await expect(page.locator("#acct-name")).toHaveValue("");
      await expect(page.locator("#acct-name")).toHaveAttribute(
        "placeholder",
        "留空则显示邮箱地址",
      );
      await dialog.getByRole("button", { name: "保存", exact: true }).click();
      await expect.poll(() => calls.accounts.length).toBe(1);
      const put = calls.accounts[0] as {
        method: string;
        id: string;
        body: Record<string, unknown>;
      };
      expect(put.method).toBe("PUT");
      expect(put.id).toBe("acc1");
      expect(put.body.displayName, "留空要原样下发（后端据此清掉备注名）").toBe("");
    });

    /**
     * 账号选择器的显示名优先级（2026-10-11 用户定稿）：
     * **备注名 + 地址 > 发件人姓名 + 地址 > 只剩地址**——只有备注名与发件人姓名**都**空时
     * 才只显示地址，且地址**不放大字号**（此前那一支走「单行放大一档」的 text-base 16px，
     * 邮箱地址比账号名（14px）还大；2026-10-12 再降一档到 text-xs 12px）。
     */
    test("账号选择器：显示名优先级 备注名 > 发件人姓名 > 地址，只剩地址时不放大", async ({
      page,
    }) => {
      const calls = {
        flags: [] as unknown[],
        send: [] as unknown[],
        delete: [] as unknown[],
        accountStore: undefined as Record<string, unknown>[] | undefined,
      };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      const trigger = page.getByRole("button", { name: "按账号筛选" });
      // ⚠ 触发器内部还有一份**不可见**的测量探针（同样的 AccountText 结构），故一律用
      //   `:visible` 限定到真正上屏的那份，否则严格模式会因为两个命中直接报错
      const visible = (slot: string) => trigger.locator(`[data-slot="${slot}"]:visible`);
      const fontOf = (slot: string) =>
        visible(slot).evaluate((el) => getComputedStyle(el).fontSize);
      const pickAcc1 = async (menuName: RegExp) => {
        await trigger.click();
        await page.getByRole("menuitem", { name: menuName }).click();
      };

      // ① 有备注名 → 「备注名 + 地址」
      await gotoReady(page, "/mail");
      await pickAcc1(/主账号/);
      await expect(visible("account-name")).toHaveText("主账号");
      await expect(visible("account-email")).toHaveText("me@mail.example.cn");

      // ② 备注名清空、有发件人姓名 → 「发件人姓名 + 地址」（换账号时会重新读 /accounts）
      calls.accountStore![0].displayName = "";
      calls.accountStore![0].senderName = "Yu Shaoyuan";
      await gotoReady(page, "/mail");
      await pickAcc1(/Yu Shaoyuan/);
      await expect(visible("account-name")).toHaveText("Yu Shaoyuan");
      await expect(visible("account-email")).toHaveText("me@mail.example.cn");
      // 菜单项与触发器同源（都走 accountLabel）——菜单里也认发件人姓名
      await trigger.click();
      await expect(
        page.getByRole("menuitem", { name: /Yu Shaoyuan<me@mail\.example\.cn>/ }),
      ).toBeVisible();
      await page.keyboard.press("Escape");

      // ③ 备注名与发件人姓名都空 → 只剩地址，且**不跟着放大**
      calls.accountStore![0].senderName = "";
      await gotoReady(page, "/mail");
      await pickAcc1(/me@mail\.example\.cn/);
      await expect(visible("account-address")).toHaveText("me@mail.example.cn");
      // 只有一行了：两行形态的邮箱行不该再出现（否则同一串地址显示两遍）
      await expect(trigger.locator('[data-slot="account-email"]')).toHaveCount(0);
      // ⚠ 字号要等过渡跑完再读（触发器的 font-size 走 MOTION_SIZE 过渡，切账号后立刻取
      //   会读到 14.7px 这种中间帧）——故用会重试的 poll，不用瞬时快照
      await expect
        .poll(() => fontOf("account-address"), {
          message: "地址与两行形态的邮箱行同档（text-xs）",
        })
        .toBe("12px");
      // 对照组：切回「全部账号」，它的单行标签仍放大一档（16px）——
      // 两条断言一起才说明「12px 不是整体字号变了」，而是地址这一支刻意不放大
      await trigger.click();
      await page.getByRole("menuitem", { name: /全部账号/ }).click();
      await expect(visible("account-name")).toHaveText("全部账号");
      await expect
        .poll(() => fontOf("account-name"), { message: "「全部账号」保持放大一档" })
        .toBe("16px");
    });

    /**
     * 行 1 宽度分配（2026-10-12 用户要求：「写邮件缩成图标不就能把邮箱地址显示全吗」）：
     * 账号格**实测**需求宽 > 「写邮件保持完整」时的可用宽 ⇒ 写邮件收成纯图标（让出 46px），
     * 账号地址随即完整上屏；切回短文案（「全部账号」/ 短备注名）自动恢复文字。
     * ⚠ 判据必须是**实测**需求宽，不是固定预算——2026-10-05 那版按常量预算算，单行账号
     *   `我<邮箱>` 就要 233px，于是英文（Compose 95px）下恒为真：写邮件永远没文字、取消
     *   搜索也不恢复（用户两次报障后整条规则被删）。本用例第 ① 段就是这条的对照组。
     */
    test("长地址账号：写邮件自动收成图标把地址让出来，切回短文案即恢复", async ({ page }) => {
      const calls = {
        flags: [] as unknown[],
        send: [] as unknown[],
        delete: [] as unknown[],
        accountStore: undefined as Record<string, unknown>[] | undefined,
      };
      await stubMailApi(page, calls);
      // acc1：备注名与发件人姓名都空（→ 触发器只剩地址）+ 一条**刚好**放不下的地址：
      // 写邮件保持完整时账号格 202px，而它需要 ≈218px；写邮件收成图标后账号格 248px → 218 装得下。
      // ⚠ 地址不能任意长：再长（如 46 字符）收成图标也放不下，那样「不裁」的断言就不成立
      calls.accountStore![0].displayName = "";
      calls.accountStore![0].senderName = "";
      calls.accountStore![0].email = "shaoyuan@example-univ.cn";
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);
      await gotoReady(page, "/mail");

      const trigger = page.getByRole("button", { name: "按账号筛选" });
      // ⚠ 写邮件文字段收起后宽度为 0（grid 轨道 0fr + overflow-hidden）——**不能**用
      //   `:visible` 限定：收起后就再也匹配不到，poll 会卡在最后一次可见时的中间值上
      //   （实测：报 `Received: 0.123382` + 5s 超时，像是振荡，其实只是定位器失配）。
      //   它一直在 DOM 里（可访问名靠它保稳定），直接取计算透明度即可。
      const composeTextOpacity = () =>
        page
          .locator('[data-slot="compose-label"] > span')
          .evaluate((el) => getComputedStyle(el).opacity);

      // ① 对照组：「全部账号」文案短 → 写邮件保持完整文字
      await expect.poll(composeTextOpacity, { message: "短文案下写邮件该有文字" }).toBe("1");
      // ② 选中长地址账号 → 写邮件收成图标，地址**完整**上屏
      await trigger.click();
      await page.getByRole("menuitem", { name: /shaoyuan@example-univ\.cn/ }).click();
      await expect.poll(composeTextOpacity, { message: "长地址账号下写邮件该收成图标" }).toBe("0");
      const addr = trigger.locator('[data-slot="account-address"]:visible');
      await expect(addr).toHaveText("shaoyuan@example-univ.cn");
      // ⚠ 「显示全」的判据是**没有溢出**（scrollWidth ≤ clientWidth）：文本一直在 DOM 里，
      //   只断言内容会假过——被 ellipsis 裁掉的部分并未从 textContent 消失
      expect(
        await addr.evaluate((el) => el.scrollWidth - el.clientWidth),
        "地址不该被裁（写邮件让出的宽度就是给它用的）",
      ).toBeLessThanOrEqual(0);
      // ③ 切回「全部账号」→ 文字恢复：规则不能是单向常驻（2026-10-05 的教训）
      await trigger.click();
      await page.getByRole("menuitem", { name: /全部账号/ }).click();
      await expect.poll(composeTextOpacity, { message: "切回短文案后写邮件该恢复文字" }).toBe("1");
    });

    test("账号颜色：历史缺省色按色板渲染（不是原样内联），五个色板色互不相同", async ({ page }) => {
      const calls = {
        flags: [] as unknown[],
        send: [] as unknown[],
        delete: [] as unknown[],
        accountStore: undefined as Record<string, unknown>[] | undefined,
      };
      await stubMailApi(page, calls);
      // 复现历史注册表：老版本 webmaild 给每个新账号填的是写死的 `#0ea5e9`
      calls.accountStore![0].color = "#0ea5e9";
      // 再补三个账号占住其余色板色：色板一共 5 个，「五色互不相同」这条要有五个色点才验得了
      for (const [id, displayName, color] of [
        ["acc3", "第三", "pink"],
        ["acc4", "第四", "orange"],
        ["acc5", "第五", "teal"],
      ]) {
        calls.accountStore!.push({ ...calls.accountStore![0], id, displayName, color, unread: 0 });
      }
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      await page.getByRole("button", { name: "账号", exact: true }).click();
      const rows = page.locator('[data-slot="account-list"] > li');
      await expect(rows).toHaveCount(5);

      const c = await colorProbe(page);
      // 账号色点（历史缺省色 + 其余四色）互不相同：色板值的唯一来源是生成器，
      // 出现重复值就说明生成器/别名坏了（用户最初报的就是「多个账号颜色没有区别」）
      const dots = Object.values(c.dialog);
      expect(dots.length, "应读到五个色点").toBe(5);
      expect(new Set(dots).size, "五个色板色必须互不相同").toBe(5);
      // 历史缺省色走别名渲染成色板 cyan，而不是把 `#0ea5e9` 原样内联（那会与同组色不是一套）
      expect(c.dialog["主账号"], "历史缺省色不能是注册表里那个原样的 #0ea5e9").not.toBe("#0ea5e9");
      expect(c.bar["主账号"], "底栏与弹窗列表必须同色").toBe(c.dialog["主账号"]);
    });

    test("未读角标：大标题显示未读总数，收到新邮件弹提醒（toast + 动画）", async ({ page }) => {
      const calls = {
        flags: [],
        send: [],
        delete: [],
        accountStore: undefined as Record<string, unknown>[] | undefined,
        healthStore: undefined as { lastNewMail: string; lastSync: string } | undefined,
      };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      // 角标 = 账号未读之和（acc1: 3 + acc2: 0）
      const badge = page.locator('[data-slot="mail-unread-count"]');
      await expect(badge).toHaveText("3");

      // 模拟「收到 2 封新邮件」：改桩的未读数 + 推进 /health 的 lastNewMail
      // （提醒器只认 lastNewMail 前进——未读总数上升本身不弹提醒，「标为未读」也会上升），
      // 然后触发 visibilitychange 立即重取
      calls.accountStore![0].unread = 5;
      calls.healthStore!.lastNewMail = new Date(Date.now() + 60_000).toISOString();
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      // 弹提醒（toast）+ 角标更新 + 弹跳动画
      // ⚠ toast 视口在 DOM 里有两个实例（严格模式冲突），断言标题节点
      await expect(page.locator('[data-slot="toast-title"]')).toContainText("收到 2 封新邮件");
      await expect(badge).toHaveText("5");
      await expect(badge).toHaveClass(/mail-unread-pop/);

      // 读屏播报通道（2026-10-11）：Base UI 的 toast viewport 就是那个 polite live region
      // （`role=region aria-live=polite aria-relevant="additions text"`，插入即播报）。
      // 锁两点：① 全站只有**一个** Notifications region（此前 Providers 里多挂了一份空
      // viewport → 两个同名地标，多出来的那个迟早变成双份播报）；② 这条 toast 的标题确实
      // 在它**里面**——这才是「插入即播报」的事实依据。
      const live = page.locator('[role="region"][aria-label="Notifications"]');
      await expect(live).toHaveCount(1);
      await expect(live.locator('[data-slot="toast-title"]')).toContainText("收到 2 封新邮件");
    });

    /**
     * 新邮件提醒**点得动**（2026-10-28 用户报）：「收到新邮件时会有弹窗提示，但是点击
     * 弹窗似乎并没有反应（不会跳转）（至少在移动端是这样）」。
     *
     * 根因：`announce()` 只 `toast.add({ title, type })`——这条提醒没有任何点击处理，
     * 气泡正文是死的（只有右上角 ✕ 能关）。修法两条路径都去 `/mail`：`data.onActivate`
     * 让整条可点（触摸 / 鼠标），`actionProps` 为键盘 / 读屏提供可聚焦的「查看」按钮。
     * 只补其中一条都不够：移动端的习惯是直接戳气泡，键盘用户点不到一个不可聚焦的 div。
     *
     * 在**首页**触发：邮箱页里跳到 `/mail` 看不出 URL 变化。视口取 390×844（用户报障
     * 的场景，同时覆盖窄屏下气泡不会把「查看」挤出屏幕）。点击目标是标题（气泡正文区），
     * 不是「查看」按钮。
     */
    test("新邮件提醒：点击 toast 跳到邮箱（移动端）", async ({ page }) => {
      // 首页上先确认 watcher 跑完首轮（首轮只建基线不提示）：它每次轮询都会广播
      // `mail:unread`，用它计数，避免「改数据时基线还没建立 → 永远不弹」的竞态
      await page.addInitScript(() => {
        const w = window as unknown as { __mailPolls?: number };
        w.__mailPolls = 0;
        window.addEventListener("mail:unread", () => {
          w.__mailPolls = (w.__mailPolls ?? 0) + 1;
        });
      });

      const calls = {
        flags: [],
        send: [],
        delete: [],
        accountStore: undefined as Record<string, unknown>[] | undefined,
        healthStore: undefined as { lastNewMail: string; lastSync: string } | undefined,
      };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await page.setViewportSize({ width: 390, height: 844 });
      await gotoReady(page, "/");
      await expect
        .poll(() =>
          page.evaluate(() => (window as unknown as { __mailPolls?: number }).__mailPolls ?? 0),
        )
        .toBeGreaterThan(0);

      // 模拟新邮件到达（与「未读角标」用例同一套桩）
      calls.accountStore![0].unread = 4;
      calls.healthStore!.lastNewMail = new Date(Date.now() + 60_000).toISOString();
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));

      const title = page.locator('[data-slot="toast-title"]');
      await expect(title).toContainText("收到 1 封新邮件");
      // 键盘 / 读屏的可聚焦入口（只靠「整条可点」，键盘用户没有入口）
      await expect(page.locator('[data-slot="toast-action"]')).toHaveText("查看");

      // 点 ✕ 只关闭、不跳转（整条可点最容易把关闭按钮一起吞掉——等它退场再断 URL）
      await page.locator('[data-slot="toast-close"]').click();
      await expect(title).toHaveCount(0);
      await expect(page).toHaveURL(/\/$/);

      // 再来一封，点气泡正文（移动端的习惯动作）
      calls.healthStore!.lastNewMail = new Date(Date.now() + 120_000).toISOString();
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await expect(title).toContainText("收到 1 封新邮件");
      await title.click();
      await expect(page).toHaveURL(/\/mail$/);
    });

    /**
     * 新邮件到达时**左栏列表也要跟着长出来**（2026-10-16 用户报）：
     * 「页面开着的时候收到新邮件，右上角弹了提醒、角标也涨了，但左栏列表里没有那一封」。
     *
     * 根因：`mail:new-mail` 事件此前只有未读角标一个听众，列表的自动刷新只在**抓取期间**
     * （回填 / 首次同步）才挂定时器——平时收到新邮件只有「手动点刷新」一条路。
     * 修法：列表订阅同一个事件，静默 `merge` 一次首屏（不替换已有行、不动分页游标，
     * 见 `mail-client.tsx` 的 merge 注释）。
     *
     * 断言刻意**不点任何按钮、不重载页面**：要锁的就是「什么都没做，它自己来了」。
     * ⚠ 回归时（把事件的第二个听众删掉）本用例会红——列表会停在 `before` 行。
     */
    test("收到新邮件：左栏列表自动长出新行（不用手动刷新）", async ({ page }) => {
      const calls = {
        flags: [],
        send: [],
        delete: [],
        accountStore: undefined as Record<string, unknown>[] | undefined,
        healthStore: undefined as { lastNewMail: string; lastSync: string } | undefined,
        listStore: undefined as unknown[] | undefined,
      };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      const rows = page.locator('[data-slot="mail-list"] > li');
      await expect(rows.first()).toBeVisible();
      const before = await rows.count();
      await expect(page.getByText("刚到的这一封")).toHaveCount(0);

      // 后台抓进一封：列表桩头部插一封 + 推进 /health 的 lastNewMail
      // （提醒器只认这个信号前进——判据见 new-mail-notifier.tsx 文件头注释）
      calls.listStore = [
        mailItem({
          messageId: "mid:incoming@test.local",
          date: "2026-10-16T02:00:00.000Z",
          subject: "刚到的这一封",
          fromAddr: "fresh@example.net",
          fromName: "新人",
          snippet: "刚刚收到",
        }),
        ...MAIL_LIST,
      ];
      calls.accountStore![0].unread = 4;
      calls.healthStore!.lastNewMail = new Date(Date.now() + 60_000).toISOString();
      // 触发 watcher 立即重取（真实场景里它也会在 2 秒后的下一拍发现）
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));

      // 不点刷新、不重载：列表自己长出来，且新行落在最上面（列表按日期倒序）
      await expect(rows).toHaveCount(before + 1, { timeout: 10_000 });
      await expect(rows.first()).toContainText("刚到的这一封");
    });

    /**
     * 新邮件到达时，**未读数字与「全部标为已读」的可用性**也要跟着刷新（2026-10-17 用户报
     * 「邮件列表现在能够自动刷新，但是『一键已读』按钮却不会自动刷新」）。
     *
     * 根因：上面那条刷新听众只重取了列表（`loadCurrent`），没重取 `/accounts`——而这个按钮的
     * disabled（`markAllNothing`）与「未读」开关上的数字都来自 `accounts[].unread`。于是新行
     * 已经出现在眼前，按钮却还停在「没有未读邮件」的禁用态（从「全部已读」开始时最明显）。
     *
     * 起点刻意设成 **0 未读**（按钮禁用）——默认桩的 acc1 有 3 封未读，从那里出发按钮本来就是
     * 亮的，用例会变成永真。断言同样**不点任何按钮**：列表、数字、可用性三者都必须自己更新；
     * 回归（把 `refresh` 里的 `loadAccounts()` 删掉）时后两条会红。
     */
    test("收到新邮件：一键已读按钮与未读数字同步刷新", async ({ page }) => {
      const calls = {
        flags: [],
        send: [],
        delete: [],
        accountStore: undefined as Record<string, unknown>[] | undefined,
        healthStore: undefined as { lastNewMail: string; lastSync: string } | undefined,
        listStore: undefined as unknown[] | undefined,
      };
      await stubMailApi(page, calls);
      // 起点：全部已读 → 「全部标为已读」无事可做（禁用）
      calls.accountStore![0].unread = 0;
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      const markAll = page.getByRole("button", { name: "全部标为已读" });
      await expect(markAll).toBeDisabled();
      await expect(markAll).toHaveAttribute("title", "没有未读邮件");
      await expect(page.locator('[data-slot="unseen-count"]')).toHaveCount(0);

      // 后台抓进一封：列表桩头部插一封 + 未读 +1 + 推进 /health 的 lastNewMail
      calls.listStore = [
        mailItem({
          messageId: "mid:incoming@test.local",
          date: "2026-10-17T02:00:00.000Z",
          subject: "刚到的这一封",
          fromAddr: "fresh@example.net",
          fromName: "新人",
          snippet: "刚刚收到",
        }),
        ...MAIL_LIST,
      ];
      calls.accountStore![0].unread = 1;
      calls.healthStore!.lastNewMail = new Date(Date.now() + 60_000).toISOString();
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));

      // 不点刷新、不重载：新行、未读数字、按钮可用性三样一起自己跟上
      await expect(page.getByText("刚到的这一封")).toBeVisible({ timeout: 10_000 });
      await expect(page.locator('[data-slot="unseen-count"]')).toHaveText("1");
      await expect(markAll).toBeEnabled();
      await expect(markAll).toHaveAttribute("title", "全部标为已读");
    });

    /**
     * 搜索态收到新邮件：列表**不动**（搜索时列表自己变会打断阅读），但未读数字与
     * 「全部标为已读」的可用性必须跟上（2026-10-17 审计）。
     *
     * 旧实现里静默刷新的 effect 在 `q.trim()` / 草稿视图下**整段提前 return**，连
     * `loadAccounts()` 也一起跳过——页头角标（watcher 另一个轮询）已经变了，工具栏的
     * 开关数字与按钮却停在旧值，得退出搜索才更新。
     */
    test("搜索态收到新邮件：列表不动，未读数字与一键已读照常更新", async ({ page }) => {
      const calls = {
        flags: [],
        send: [],
        delete: [],
        accountStore: undefined as Record<string, unknown>[] | undefined,
        healthStore: undefined as { lastNewMail: string; lastSync: string } | undefined,
        listStore: undefined as unknown[] | undefined,
      };
      await stubMailApi(page, calls);
      // 起点：全部已读（按钮禁用）
      calls.accountStore![0].unread = 0;
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      const pane = page.locator('[data-slot="mail-pane-list"]');
      const rows = page.locator('[data-slot="mail-list"] > li');
      const markAll = page.getByRole("button", { name: "全部标为已读" });
      await expect(markAll).toBeDisabled();

      // 开始搜索：只匹配 Weekly（1 行）
      await pane.getByRole("button", { name: "搜索", exact: true }).click();
      await pane.getByRole("textbox", { name: "搜索邮件…" }).fill("Weekly");
      await expect(rows).toHaveCount(1);
      await expect(rows.first()).toContainText("Weekly Digest");

      // 后台进一封**不匹配**的新邮件
      calls.listStore = [
        mailItem({
          messageId: "mid:search-incoming@test.local",
          date: "2026-10-17T04:00:00.000Z",
          subject: "刚到的这一封",
          fromAddr: "fresh@example.net",
          snippet: "刚刚收到",
        }),
        ...MAIL_LIST,
      ];
      calls.accountStore![0].unread = 1;
      calls.healthStore!.lastNewMail = new Date(Date.now() + 60_000).toISOString();
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));

      // 列表保持搜索结果（不插入新行），数字与按钮自己跟上
      await expect(page.locator('[data-slot="unseen-count"]')).toHaveText("1");
      await expect(markAll).toBeEnabled();
      await expect(rows).toHaveCount(1);
    });

    /**
     * 发信成功后列表要自己多出那封留底（2026-10-16 用户追问「『全部』tab 下的列表不也
     * 该刷新吗」）。
     *
     * ⚠ 这条特别容易漏成永真：`ComposeForm` 发完 `router.push("/mail")`，看起来像「回列表
     *   页了自然会重取」。实际写邮件页与邮箱**共用同一个 layout** —— 左栏列表在整个写信
     *   期间都挂着，push 只换右栏；`view` 也从 URL 同步回 state（只在挂载时读一次），
     *   所以不广播 `mail:sent` 的话列表一动不动。
     */
    test("发信成功：左栏列表自动多出那封留底（全部 tab）", async ({ page }) => {
      const calls = { flags: [], send: [] as unknown[], delete: [], listStore: undefined as unknown[] | undefined };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      const rows = page.locator('[data-slot="mail-list"] > li');
      await expect(rows.first()).toBeVisible();
      const before = await rows.count();
      await expect(page.getByText("刚写完的这封")).toHaveCount(0);

      await page.getByRole("link", { name: "写邮件" }).click();
      await expect(page).toHaveURL(/\/mail\/compose/);
      await pickSender(page, "me@mail.example.cn");
      await page.locator("#mail-to").fill("someone@example.org");
      await page.locator("#mail-subject").fill("刚写完的这封");
      await page.locator("#mail-body").fill("正文");
      // 服务商侧留底：发出去的这一封会落在「已发送」（桩不自己造，用例显式摆上）
      calls.listStore = [
        mailItem({
          messageId: "mid:sent-now@test.local",
          date: "2026-10-16T03:00:00.000Z",
          subject: "刚写完的这封",
          fromAddr: "ysy@edu.example.cn",
          snippet: "正文",
          copies: [{ accountId: "acc1", folder: "已发送", uid: 9 }],
        }),
        ...MAIL_LIST,
      ];
      await page.getByRole("button", { name: "发送" }).click();
      await expect.poll(() => calls.send.length).toBe(1);
      await expect(page).toHaveURL(/\/mail(\?[^/]*)?$/);

      // 不点刷新：列表自己多出这一封
      await expect(rows).toHaveCount(before + 1, { timeout: 10_000 });
      await expect(rows.first()).toContainText("刚写完的这封");
    });

    /**
     * 页内快速回复发信成功后，左栏列表也要自己多出留底（2026-10-17 审计）。
     *
     * `quickSend` 之前只 toast + 清空输入，不广播 `mail:sent`：同一页里完整写信会刷新
     * 列表，而快速回复不会——「发件」tab 要等到下一轮同步心跳（≤10s）才出现这封信。
     */
    test("快速回复：发信成功后左栏列表自动多出那封留底", async ({ page }) => {
      const calls = { flags: [], send: [] as unknown[], delete: [], listStore: undefined as unknown[] | undefined };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      const rows = page.locator('[data-slot="mail-list"] > li');
      await expect(rows.first()).toBeVisible();
      const before = await rows.count();

      // 打开第一封（桩返回 w03 详情），展开快速回复并发送
      await rows.nth(0).locator("[data-mail-row]").click();
      const detail = page.locator('[data-slot="mail-pane-detail"]');
      await expect(detail).toContainText("HTML Newsletter");
      const quick = detail.locator('[data-slot="mail-quick-reply"]');
      await quick.getByRole("button", { name: "快速回复" }).click();
      await quick.locator("textarea").fill("谢谢，收到了。");

      // 服务商侧留底（桩不自己造，用例显式摆上）：与完整写信用例同一做法
      calls.listStore = [
        mailItem({
          messageId: "mid:quick-sent@test.local",
          date: "2026-10-17T05:00:00.000Z",
          subject: "Re: HTML Newsletter",
          fromAddr: "me@mail.example.cn",
          snippet: "谢谢，收到了。",
          copies: [{ accountId: "acc1", folder: "已发送", uid: 10 }],
        }),
        ...MAIL_LIST,
      ];
      await quick.getByRole("button", { name: "发送", exact: true }).click();
      await expect.poll(() => calls.send.length).toBe(1);

      // 不点刷新：列表自己多出这一封（回归时这里会停在 before）
      await expect(rows).toHaveCount(before + 1, { timeout: 10_000 });
      await expect(rows.first()).toContainText("Re: HTML Newsletter");
    });

    /**
     * 换一封信时，**所有按封状态**都必须复位（2026-10-17 审计）。
     *
     * App Router 在 `/mail/message/:id` 之间导航时复用同一个页面/组件实例。旧实现只复位了
     * 会话/附件折叠，快速回复的文字、错误页、`remoteShown` 等都跨信遗留——最严重的是：
     * 在 A 的快速回复里写的信，切到 B 后点发送，发件人/收件人却是 B 的（内容发错人）。
     * 修法是页面层的 `key={messageId}`。
     */
    test("详情页：换信时快速回复与错误态都复位（不会把 A 的草稿发给 B）", async ({ page }) => {
      const calls = { flags: [], send: [], delete: [], detailError: undefined as number | undefined };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      const rows = page.locator('[data-slot="mail-list"] > li');
      const detail = page.locator('[data-slot="mail-pane-detail"]');

      // 打开第一封，在快速回复里写一半
      await rows.nth(0).locator("[data-mail-row]").click();
      await expect(detail).toContainText("HTML Newsletter");
      const quick = detail.locator('[data-slot="mail-quick-reply"]');
      await quick.getByRole("button", { name: "快速回复" }).click();
      await expect(quick).toHaveAttribute("data-open", "true");
      await quick.locator("textarea").fill("写给 A 的信");

      // ① 切到另一封：快速回复回到收起位、文字为空
      await rows.nth(2).locator("[data-mail-row]").click();
      await expect(detail).toContainText("Weekly Digest");
      await expect(quick).toHaveAttribute("data-open", "false");
      await expect(quick.locator("textarea")).toHaveValue("");

      // ② 错误态不跨信：A 的请求失败 → 切到 B → 错误页不能粘住
      calls.detailError = 502;
      await rows.nth(3).locator("[data-mail-row]").click();
      await expect(detail).toContainText("邮件服务暂时不可用");
      calls.detailError = undefined;
      await rows.nth(2).locator("[data-mail-row]").click();
      await expect(detail).toContainText("Weekly Digest");
      await expect(detail).not.toContainText("邮件服务暂时不可用");
    });

    /**
     * 切回页面（`visibilitychange` → visible）时列表静默刷新（2026-10-16）。
     *
     * 覆盖的是「手机 / 别的客户端动了邮件，回到电脑时列表已经过时」：抓取轮询只认
     * 「**收件箱**进了新邮件」，手机端标已读 / 删信 / 发信都不会触发任何本页事件；
     * 而回到页面这个时机是**零轮询成本**的同步点（与 watcher 的 onVisible 同一理由）。
     * ⚠ 这里锁的是「消失的行真的会消失」——合并刷新必须让**首屏范围内的行以服务端为准**，
     *   只往列表里加行的写法（光插入不删除）在这条上会红。
     */
    test("切回页面：列表跟上别处的改动（手机上删的信不再赖着）", async ({ page }) => {
      const calls = { flags: [], send: [], delete: [], listStore: undefined as unknown[] | undefined };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      const rows = page.locator('[data-slot="mail-list"] > li');
      await expect(rows.first()).toBeVisible();
      const before = await rows.count();
      await expect(page.getByText("Weekly Digest")).toBeVisible();

      // 手机上删掉了一封：服务端不再返回它
      calls.listStore = MAIL_LIST.filter((m) => m.subject !== "Weekly Digest");
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));

      await expect(rows).toHaveCount(before - 1, { timeout: 10_000 });
      await expect(page.getByText("Weekly Digest")).toHaveCount(0);
    });

    /**
     * 兜底刷新：服务端跑完一轮同步，列表自己跟上（2026-10-16 用户要求「只要最好的
     * 用户体验」）。
     *
     * 覆盖的是**没有任何本页事件**的那一类变化：手机端 / 网页版 / 服务商端规则动过邮件，
     * 而收件箱没进新信（`lastNewMail` 不动）→ 本页一个事件都收不到。信号 = `/health`
     * 每账号的 `lastSync` 前进（同步轮次心跳），由全站**已有**的 2 秒探针发现，不新增轮询。
     *
     * 写法上刻意**不触发 `visibilitychange`**（那会走「切回页面」那条路、失去区分度）：
     * 只改桩，让 watcher 自己在 2 秒后的下一拍发现。
     * 前半段还锁一条负向契约：`lastSync` 不动时列表**不许**自己变（兜底 ≠ 定频轮询）。
     */
    test("兜底刷新：服务端跑完一轮同步，列表自己跟上（无任何本页事件）", async ({ page }) => {
      const calls = {
        flags: [],
        send: [],
        delete: [],
        listStore: undefined as unknown[] | undefined,
        healthStore: undefined as { lastNewMail: string; lastSync: string } | undefined,
      };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      const rows = page.locator('[data-slot="mail-list"] > li');
      await expect(rows.first()).toBeVisible();
      const before = await rows.count();

      // ① 负向：后台数据变了、但 lastSync 没前进 → 探针跑过一拍，列表不许动
      //    （这一段同时保证 watcher 的基线已经建立，否则下面那次前进会被当成「首轮」吞掉）
      calls.listStore = [
        mailItem({
          messageId: "mid:elsewhere@test.local",
          date: "2026-10-16T04:00:00.000Z",
          subject: "在别处改动过的那封",
          fromAddr: "someone@example.net",
          snippet: "别处操作的结果",
        }),
        ...MAIL_LIST,
      ];
      await page.waitForTimeout(2_600); // 覆盖至少一拍 2 秒探针
      // 负向契约：lastSync 没动，列表不许自己变（兜底刷新不是定频轮询）
      await expect(rows).toHaveCount(before);

      // ② 服务端刚跑完一轮同步（lastSync 前进）→ 下一拍探针发现 → 列表静默跟上
      calls.healthStore!.lastSync = new Date(Date.now() + 60_000).toISOString();
      await expect(rows).toHaveCount(before + 1, { timeout: 15_000 });
      await expect(page.getByText("在别处改动过的那封")).toBeVisible();
    });

    /**
     * 静默刷新不能把分页游标往回拨（2026-10-17 审计）。
     *
     * `reconcile` 会保留「比首屏更老」的已加载页，而服务端的 `next` 指向**首屏最后一封
     * 之后**——旧实现无条件 `setNext(data.next)`，于是已经加载完的列表在每次后台刷新后
     * 都会重新长出「加载更多」/哨兵续页，把保留下来的整页再取一遍：同一封邮件出现两次，
     * React 还报重复 key。
     *
     * 写法：每页 2 条，等哨兵把 5 条全部自动加载完（`next = null`、按钮消失）→ 触发一次
     * 静默刷新 → 游标必须仍是 null。修复前：按钮重新出现、自动续页把行数从 5 拉到 8。
     */
    test("静默刷新：已加载完的列表不会重新长出「加载更多」/重复行", async ({ page }) => {
      const calls = {
        flags: [],
        send: [],
        delete: [],
        pageSize: 2,
        listQueries: [] as string[],
      };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      const rows = page.locator('[data-slot="mail-list"] > li');
      const more = page.locator('[data-slot="mail-load-more"]');
      // 哨兵自动续页：等 5 条全部加载完
      await expect(rows).toHaveCount(MAIL_LIST.length, { timeout: 10_000 });
      await expect(more).toHaveCount(0);

      // 触发静默刷新（切回页面 = 零轮询成本的同步点），等它的列表请求回来
      const queriesBefore = calls.listQueries.length;
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await expect
        .poll(() => calls.listQueries.length, { message: "静默刷新应该重取一次首屏" })
        .toBeGreaterThan(queriesBefore);

      // 若游标被回拨，哨兵会立刻发起 `before=...` 续页；给它 1 秒时间暴露
      await page
        .waitForResponse((r) => r.url().includes("before=") && r.request().method() === "GET", {
          timeout: 1_000,
        })
        .catch(() => null);

      await expect(more, "已加载完时不该凭空冒出「加载更多」").toHaveCount(0);
      await expect(rows, "行数不能因重复续页而变多").toHaveCount(MAIL_LIST.length);
    });

    /**
     * 页面不可见时到达的新邮件：**先攒着**，回到页面才弹（2026-10-11）。
     *
     * 为什么：读屏的 polite 播报只有用户听得见才有意义——在别的标签页里把它念完等于
     * 没念（视觉上等价，toast 的倒计时在窗口失焦时本来就暂停）。
     *
     * 写法：① `document.visibilityState` 打桩伪造「不可见」，不依赖真实切窗口；
     * ② watcher 在不可见时只能靠 2 秒的 interval 发现新邮件，装假时钟快进 31 秒
     * 覆盖多拍（真实等 31 秒太慢）。假时钟必须在 goto 之前装——interval 是用它建出来的。
     */
    test("新邮件提醒：页面不可见时先攒着，回到页面才弹（读屏才听得到）", async ({ page }) => {
      await page.clock.install();
      const calls = {
        flags: [],
        send: [],
        delete: [],
        accountStore: undefined as Record<string, unknown>[] | undefined,
        healthStore: undefined as { lastNewMail: string; lastSync: string } | undefined,
      };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);
      await gotoReady(page, "/mail");

      const setVisibility = (state: "hidden" | "visible") =>
        page.evaluate((value) => {
          Object.defineProperty(document, "visibilityState", { configurable: true, get: () => value });
        }, state);

      // ---- 不可见期间到了 2 封（未读 3 → 5） ----
      await setVisibility("hidden");
      calls.accountStore![0].unread = 5;
      calls.healthStore!.lastNewMail = new Date(Date.now() + 60_000).toISOString();
      await page.clock.runFor("00:31");
      await expect(
        page.locator('[data-slot="toast-title"]'),
        "页面不可见时不该弹提醒（弹了读屏也听不见，回来反而错过）",
      ).toHaveCount(0);

      // ---- 回到页面：这一刻才弹（顺带完成播报） ----
      await setVisibility("visible");
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await expect(page.locator('[data-slot="toast-title"]')).toContainText("收到 2 封新邮件");
    });

    /**
     * 系统「减弱动态效果」（`prefers-reduced-motion: reduce`）：/mail 的过渡与进出场动画
     * 全部关掉，但状态机照常（菜单照样开、Esc 照样关、不残留）。
     *
     * ⚠ 这条用例存在的理由（2026-10-11）：降级全靠 Tailwind 变体，而变体之间比的是
     *   **产出 CSS 里的先后顺序**。实测 Tailwind v4 把 `motion-reduce:animate-none`
     *   排在 `data-open:animate-in` **前面**，同优先级下后者胜、动画照播；所以覆盖
     *   tw-animate-css 进出场的那几处必须带 `!`（`motion-reduce:animate-none!`）。
     *   谁把 `!` 去掉、或删掉 MOTION_SIZE 尾巴上的 `motion-reduce:transition-none`，
     *   这条就会红。
     *
     * 判据取 computed style 而不是类名（类名在不在 DOM 里说明不了谁赢），并且配一个
     * **对照组**：默认设置下同一个菜单必须有动画名——否则「类名整体丢失」也会静默通过。
     */
    test("系统「减弱动态效果」：过渡与进出场动画全关，但开关行为不变", async ({ page }) => {
      const calls = { flags: [] as unknown[], send: [], delete: [] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      const accountTrigger = '[data-slot="dropdown-menu-trigger"]:has([data-slot="account-count"])';
      const menu = page.locator('[data-slot="dropdown-menu-content"]');
      const menuAnim = () => menu.last().evaluate((el) => getComputedStyle(el).animationName);

      // ---- 对照组：默认设置（显式声明，避免宿主机自身开了降级）动画照播 ----
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await gotoReady(page, "/mail");
      await page.locator(accountTrigger).click();
      await expect(menu.last()).toBeVisible();
      expect(await menuAnim(), "默认设置下账号菜单应有进出场动画").not.toBe("none");
      await page.keyboard.press("Escape");
      await expect(menu).toHaveCount(0);

      // ---- 降级：动画与过渡都关 ----
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.locator(accountTrigger).click();
      await expect(menu.last()).toBeVisible();
      expect(await menuAnim(), "降级下账号菜单不该有进出场动画").toBe("none");
      // 工具栏联动（此处取写邮件按钮的文字轨道，它与账号 max-width 共用 MOTION_SIZE）
      const toolbarTransition = await page
        .locator('[data-slot="compose-label"]')
        .evaluate((el) => getComputedStyle(el).transitionProperty);
      expect(toolbarTransition, "降级下工具栏联动不该有过渡").toBe("none");

      // ---- 降级下关菜单：没有动画也必须立刻卸载（Base UI 靠 getAnimations() 判断，
      //      变体写错时退出动画还在 → 这里就不会立刻消失） ----
      await page.keyboard.press("Escape");
      await expect(menu).toHaveCount(0);
    });

    test("列表：收件与发件都是我的账号时，方向角标显示双色双向箭头", async ({ page }) => {
      const calls = { flags: [], send: [], delete: [] };
      await stubMailApi(page, calls);
      // 覆盖 /messages（后注册的 route 优先）：一条「自己发给自己另一个账号」的邮件
      await page.route("**/api/mail/messages*", (route) =>
        route.fulfill({
          contentType: "application/json",
          body: JSON.stringify({
            items: [
              mailItem({
                messageId: "mid:dual@test.local",
                subject: "自己发给自己",
                fromAddr: "me@mail.example.cn",
                fromName: "我",
                to: [{ name: "", address: "ysy@edu.example.cn" }],
                copies: [
                  { accountId: "acc1", folder: "Sent", uid: 2 },
                  { accountId: "acc2", folder: "INBOX", uid: 3 },
                ],
                accounts: ["acc1", "acc2"],
              }),
            ],
            next: null,
          }),
        }),
      );
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      const badge = page
        .locator('[data-slot="mail-list"] [data-slot="mail-direction-badge"]')
        .first();
      await expect(badge).toHaveAttribute("data-direction", "both");
      // 双色双向箭头：同一图标叠两份、按横向中线切 + 整体 -45° 斜过来——
      // 转后 = 绿 ↙ 收件（emerald）+ 橙 ↗ 发件（amber），与单箭头角标同斜向
      const svgs = badge.locator("svg");
      await expect(svgs).toHaveCount(2);
      await expect(svgs.nth(0)).toHaveClass(/text-emerald-600/);
      await expect(svgs.nth(1)).toHaveClass(/text-amber-600/);
    });

    test("写邮件左栏：联系人行归属色点 + 底栏颜色图例", async ({ page }) => {
      const calls = { flags: [], send: [], delete: [] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail/compose");
      // 自动收录区（虚线卡片）：每行名字后有归属账号色点（zhang → acc1）
      const knownRow = page.locator('[data-slot="contacts-pane-known"] li').first();
      await expect(knownRow).toContainText("张老师");
      await expect(knownRow.locator('[data-slot="contact-account-dots"] span')).toHaveCount(1);
      // 点击行 = 加入收件人：2026-10-29 起带上备注名（不再只有裸地址）
      await knownRow.click();
      await expect(
        page.locator("#mail-to").locator("..").locator('[data-slot="recipient-chip"]').first(),
      ).toContainText("张老师");
      await expect(
        page.locator("#mail-to").locator("..").locator('[data-slot="recipient-chip"]').first(),
      ).toContainText("zhang@example.com");
      // 底栏颜色图例：账号名 + 本地联系人（解释色点含义）
      const legend = page.locator('[data-slot="mail-contacts-legend"]');
      await expect(legend).toContainText("主账号");
      await expect(legend).toContainText("本地联系人");
    });

    test("详情页：远程图片占位 + 「显示图片」逐封加载 + 打开即标已读", async ({ page }) => {
      const calls = { flags: [] as unknown[], send: [], delete: [], whitelist: [] as unknown[] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      await page.locator('[data-slot="mail-list"] > li').nth(1).locator("[data-mail-row]").click();
      await expect(page).toHaveURL(/\/mail\/message\//);

      // 打开即标已读（对该消息所有副本）
      await expect.poll(() => calls.flags.length).toBe(1);
      expect(calls.flags[0]).toEqual({ messageId: "mid:w03@test.local", seen: true });

      // 远程内容提示条 + 占位图（白名单外的 tracker 被剥除、白名单内的 edu.cn 保留）
      await expect(page.getByText(/已拦截 1 张外部图片/)).toBeVisible();
      const body = page.locator(".mail-body");
      await expect(body.locator("img[data-remote-src]")).toHaveCount(1);
      await expect(body.locator('img[src="https://pics.edu.cn/logo.png"]')).toHaveCount(1);
      // cid 内联附件重写到附件端点
      await expect(
        body.locator('img[src^="/api/mail/message/"][src$="/attachment/0"]'),
      ).toHaveCount(1);

      // 「显示图片」：占位图换回原远程 URL，提示条消失
      // ⚠ 2026-10-15 起两个出口合并成一颗组合按钮（用户要求）：主按钮 = 「显示图片」
      //   （一次点击直达），右侧 caret 菜单里 = 「显示图片并加入白名单」。主按钮的
      //   可访问名不再与别的按钮撞名（白名单那个现在是 menuitem），exact 只为稳妥
      const showBtn = page.getByRole("button", { name: "显示图片", exact: true });
      const caretBtn = page.getByRole("button", { name: "图片显示选项", exact: true });
      const [mainBox, caretBox] = await Promise.all([showBtn.boundingBox(), caretBtn.boundingBox()]);
      expect(
        Math.abs(caretBox!.x - (mainBox!.x + mainBox!.width)),
        "caret 必须紧贴主按钮右缘（共边，中间不留缝）",
      ).toBeLessThanOrEqual(0.5);
      await showBtn.click();
      await expect(body.locator("img[data-remote-src]")).toHaveCount(0);
      await expect(body.locator('img[src="https://tracker.example.com/hero.png"]')).toHaveCount(1);
      await expect(page.getByText(/已拦截 1 张外部图片/)).toHaveCount(0);

      // 「显示图片并加入白名单」（2026-10-14 用户要求；2026-10-15 收进 caret 菜单）：
      // 同样当场显示，另把图片域名并入白名单——先 GET 现值，再 PUT 合并后的全量数组
      // （edu.cn 已在名单里，不重复加）。
      // ⚠ 重新打开这封：`remoteShown` 是组件内存态，导航离开再回来提示条就回来了
      await gotoReady(page, "/mail");
      await page.locator('[data-slot="mail-list"] > li').nth(1).locator("[data-mail-row]").click();
      await expect(page).toHaveURL(/\/mail\/message\//);
      await expect(page.getByText(/已拦截 1 张外部图片/)).toBeVisible();
      await caretBtn.click();
      const remoteMenu = page.locator('[data-slot="dropdown-menu-content"]');
      await expect(remoteMenu.getByRole("menuitem", { name: "显示图片并加入白名单" })).toBeVisible();
      await remoteMenu.getByRole("menuitem", { name: "显示图片并加入白名单" }).click();
      await expect(body.locator("img[data-remote-src]")).toHaveCount(0);
      await expect(body.locator('img[src="https://tracker.example.com/hero.png"]')).toHaveCount(1);
      await expect.poll(() => calls.whitelist.length).toBe(1);
      expect(calls.whitelist[0]).toMatchObject({ domains: ["edu.cn", "tracker.example.com"] });
      // toast 里报出加了哪些域名——白名单是「记住」而不是「这一次」，用户据此知道记住了什么
      await expect(page.locator('[data-slot="toast-title"]')).toContainText("已加入白名单");
      await expect(page.locator('[data-slot="toast-description"]')).toContainText(
        "tracker.example.com",
      );
    });

    /**
     * 切账号重置右栏（2026-10-14 用户要求）：「切换邮箱账号时，右半区的邮件查看页面应该重置」。
     *
     * 右栏正看着的那封属于旧账号的列表，换了账号它多半已不在列表里（连左栏高亮都没了），
     * 留在右栏就是一封「无主」的信。判据 = 路由回到 `/mail`（右栏回到「选择一封邮件」）。
     * ⚠ 重选**当前**档不该重置：值没变 = 什么都没做，不该把正读着的信踢掉。
     */
    test("切换账号：右栏正看着的邮件收起（回到占位），重选当前档不动它", async ({ page }) => {
      const calls = { flags: [] as unknown[], send: [], delete: [] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await page.setViewportSize({ width: 1280, height: 900 });
      await gotoReady(page, "/mail");
      await page.locator('[data-slot="mail-list"] > li').nth(0).locator("[data-mail-row]").click();
      await expect(page).toHaveURL(/\/mail\/message\//);

      const trigger = page.getByRole("button", { name: "按账号筛选" });
      const detail = page.locator('[data-slot="mail-pane-detail"]');

      // ① 切到「学校」→ 回列表页 + 右栏占位（宽屏两栏，左栏列表照旧在）
      await trigger.click();
      await page.getByRole("menuitem", { name: /学校/ }).click();
      await expect(page).toHaveURL(/\/mail(\?|$)/);
      await expect(detail).toContainText("选择一封邮件");
      await expect(page.locator('[data-slot="mail-pane-list"]')).toBeVisible();

      // ② 切回「全部账号」（此刻不在详情页，无重置语义）→ 打开一封
      await trigger.click();
      await page.getByRole("menuitem", { name: /全部账号/ }).click();
      await page.locator('[data-slot="mail-list"] > li').nth(0).locator("[data-mail-row]").click();
      await expect(page).toHaveURL(/\/mail\/message\//);
      // ③ 重选当前档（值没变）→ 详情留着不被踢
      const opened = page.url();
      await trigger.click();
      await page.getByRole("menuitem", { name: /全部账号/ }).click();
      await expect(page).toHaveURL(opened);
      await expect(detail).not.toContainText("选择一封邮件");
    });

    /**
     * 详情页的两个「看这一栏」控件（2026-10-14 用户要求，两轮挪过位置）：**关闭**
     * （右栏回到占位）与**全屏查看**（隐藏左栏列表、详情占满面板；再点或按 `Esc` 还原）。
     *
     * ⚠ 位置（第六轮定稿，别再退回）：全屏是**中缝把手**（`mail-shell.tsx` 的
     *   `mail-pane-fullscreen`：贴在两栏分界线上、竖直居中、lg 才渲染）；关闭在**操作栏
     *   **第一枚**（「更多」的左边，`hidden lg:inline-flex`）。
     *   经历：第一版两枚并排主题行右上角（被点名「飘在标题上」）→ 第四轮全屏进中缝
     *   把手、关闭留标题行 → 第五轮关闭进操作栏（右端）→ 第六轮挪左端（「更多」之后）
     *   → 第七轮按用户要求移到「更多」左边、成为第一枚。
     *   宽度账：关闭在左端后操作栏合计中文 613 / 英文 622 ≤ 可用 637（余 24 / 15px）
     *   ——**英文的 markRead/markUnread 缩成了 Read/Unread**（en.json），别再放长。
     */
    test("详情页：关闭按钮收起右栏；全屏查看隐藏左栏、Esc 还原", async ({ page }) => {
      const calls = { flags: [] as unknown[], send: [], delete: [] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await page.setViewportSize({ width: 1280, height: 900 });
      await gotoReady(page, "/mail");
      await page.locator('[data-slot="mail-list"] > li').nth(0).locator("[data-mail-row]").click();
      await expect(page).toHaveURL(/\/mail\/message\//);

      const list = page.locator('[data-slot="mail-pane-list"]');
      const detail = page.locator('[data-slot="mail-pane-detail"]');
      const widthOf = (loc: typeof detail) =>
        loc.evaluate((el) => Math.round(el.getBoundingClientRect().width));

      // 全屏开关是**中缝把手**：不在操作栏、也不在主题行（它在 pane-detail 里）
      await expect(
        page.locator('[data-slot="message-actions"]').getByRole("button", { name: "全屏查看" }),
      ).toHaveCount(0);
      await expect(
        page.locator('[data-slot="mail-pane-detail"] [data-slot="mail-pane-fullscreen"]'),
      ).toHaveAttribute("aria-label", "全屏查看");
      // 把手竖直居中：中心与 pane-detail 中心对齐（±2px）
      const offCenter = await page
        .locator('[data-slot="mail-pane-fullscreen"]')
        .evaluate((el) => {
          const h = el.getBoundingClientRect();
          const d = document
            .querySelector('[data-slot="mail-pane-detail"]')
            ?.getBoundingClientRect();
          return d ? Math.abs(h.top + h.height / 2 - (d.top + d.height / 2)) : -1;
        });
      expect(offCenter, "把手竖直居中").toBeLessThanOrEqual(2);
      // 关闭：操作栏第一枚（「更多」的左边）
      const actionButtons = page.locator('[data-slot="message-actions"] button');
      await expect(actionButtons.nth(0)).toHaveAttribute("aria-label", "关闭");
      await expect(actionButtons.nth(1)).toHaveAttribute("aria-label", "更多");
      await expect(page.getByRole("button", { name: "关闭", exact: true })).toBeVisible();

      // ① 全屏查看：左栏收起、详情占满（比普通形态宽出 26rem 那一档）
      const normalW = await widthOf(detail);
      await page.getByRole("button", { name: "全屏查看" }).click();
      await expect(list).toBeHidden();
      await expect(page.getByRole("button", { name: "退出全屏" })).toBeVisible();
      const fullW = await widthOf(detail);
      expect(fullW, "全屏下详情应占满面板").toBeGreaterThan(normalW + 300);

      // ② Esc 还原（弹窗 / 菜单没开时 Esc 归全屏开关）
      await page.keyboard.press("Escape");
      await expect(list).toBeVisible();
      await expect(page.getByRole("button", { name: "全屏查看" })).toBeVisible();
      expect(await widthOf(detail), "退出全屏后宽度复位").toBe(normalW);

      // ③ 关闭：回列表页、右栏回到占位（左栏列表仍在）
      await page.getByRole("button", { name: "关闭", exact: true }).click();
      await expect(page).toHaveURL(/\/mail(\?|$)/);
      await expect(detail).toContainText("选择一封邮件");
      await expect(list).toBeVisible();
    });

    /**
     * 列表行「再点一次 = 退出查看」（2026-10-16 用户要求）：「在邮件列表中再次点击当前
     * 正在查看的邮件，应该退出邮件查看」。
     *
     * 宽屏两栏下左栏常驻，点当前高亮行 = 关掉右栏（回 `/mail` 占位）——与操作栏那枚
     * 「关闭」同一个落点，只是手不用挪过去。判据三项一起看（路由 + 右栏内容 + 高亮）：
     * ⚠ 只看 URL 的话，「右栏没跟着回占位」也会绿；只看占位文案的话，路由还停在详情页
     *   也会绿（占位与详情同在 `pane-detail` 里）。
     * ⚠ 最后两段是反向验证：**点别的行必须照常切换详情**（别把 toggle 写成「点任意一行
     *   都关」），以及关掉之后还能再打开（不是「点一次就锁死」）。
     * ⚠ 会话就地展开的**子行**走的是同一个回调（`mail-row.tsx` 里也是 `onOpen(m)`），
     *   这里不另建会话桩：父组件只有一个 `openItem`，子行没有独立分支。
     */
    test("列表：再点一次正在查看的那封退出详情（回占位），点别的行照常打开", async ({ page }) => {
      const calls = { flags: [] as unknown[], send: [], delete: [] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await page.setViewportSize({ width: 1280, height: 900 });
      await gotoReady(page, "/mail");

      const rows = page.locator('[data-slot="mail-list"] > li');
      const detail = page.locator('[data-slot="mail-pane-detail"]');
      const list = page.locator('[data-slot="mail-pane-list"]');
      const row = (i: number) => rows.nth(i).locator("[data-mail-row]");

      // ① 打开第一封 → 右栏进详情、该行高亮
      await row(0).click();
      await expect(page).toHaveURL(/\/mail\/message\//);
      await expect(row(0)).toHaveAttribute("aria-current", "true");
      await expect(detail).not.toContainText("选择一封邮件");

      // ② 再点同一行 → 退出查看：路由回 /mail、右栏回占位、高亮撤销，左栏列表仍在
      await row(0).click();
      await expect(page).toHaveURL(/\/mail(\?|$)/);
      await expect(detail).toContainText("选择一封邮件");
      await expect(row(0)).not.toHaveAttribute("aria-current", "true");
      await expect(list).toBeVisible();

      // ③ 退出之后还能再打开（不是「点过一次就锁死」）
      await row(0).click();
      await expect(page).toHaveURL(/\/mail\/message\//);

      // ④ 点**别的**行 = 切换详情，不是退出
      await row(1).click();
      await expect(page).toHaveURL(/\/mail\/message\//);
      await expect(row(1)).toHaveAttribute("aria-current", "true");
      await expect(row(0)).not.toHaveAttribute("aria-current", "true");
      await expect(detail).not.toContainText("选择一封邮件");

      // ⑤ 再点它自己 → 退出
      await row(1).click();
      await expect(page).toHaveURL(/\/mail(\?|$)/);
      await expect(detail).toContainText("选择一封邮件");
      await expect(list).toBeVisible();
    });

    /**
     * 专注模式（2026-10-16 用户要求）：「在 mac 上邮件内容区（尤其高度）太小」的正面解法
     * ——顶栏 / 页脚 / 浮动导航钮 / `/mail` 页头（标题 + 四颗入口）全部隐藏、页面上下留白
     * 从 48px 收到 8px，邮件面板直接吃满视口。
     *
     * ⚠ 与「全屏查看」（收左栏）是**两个独立开关**：这条用例同时钉住「左栏还在」——
     *   若哪天把它实现成「专注模式顺带走左栏」，用户就丢了一个开关的自由。
     * ⚠ 判据用**几何**（容器 / 详情栏的高度），不是「属性挂上了」：规则在 globals.css 里，
     *   只断言 `html[data-mail-focus]` 存在的话，CSS 写错了也会绿。
     * ⚠ 2026-10-16 第二轮（用户：「在关闭查看邮件时，也应该有『专注模式』的按钮，且能保持
     *   该模式」）：它从「详情页的临时形态」升级成**记住的阅读偏好**（localStorage
     *   `mail:focusMode`，见 lib/mail/focus.ts），开关也**不再只在详情页长着**——列表 /
     *   详情 / 撰写都挂着同一枚中缝把手。用例末尾接着钉住这两条：按「关闭」回列表后
     *   开关与模式都还在、刷新仍然在、列表页 Esc 能退且退出会落盘。
     */
    test("详情页：专注模式隐藏站点外壳与页头、面板吃满视口；关闭后仍在、Esc 还原", async ({
      page,
    }) => {
      const calls = { flags: [] as unknown[], send: [], delete: [] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await page.setViewportSize({ width: 1280, height: 900 });
      await gotoReady(page, "/mail");
      await page.locator('[data-slot="mail-list"] > li').nth(0).locator("[data-mail-row]").click();
      await expect(page).toHaveURL(/\/mail\/message\//);

      const header = page.locator(".site-header");
      const pageHeader = page.locator('[data-slot="mail-page-header"]');
      const footer = page.locator('[data-slot="site-footer"]');
      const detail = page.locator('[data-slot="mail-pane-detail"]');
      const list = page.locator('[data-slot="mail-pane-list"]');
      const pageBox = page.locator('[data-slot="mail-page"]');
      const shellBox = page.locator('[data-slot="mail-shell"]');
      const heightOf = (loc: typeof detail) =>
        loc.evaluate((el) => Math.round(el.getBoundingClientRect().height));
      const widthOf = (loc: typeof detail) =>
        loc.evaluate((el) => Math.round(el.getBoundingClientRect().width));
      /** 四周外边距：专注模式要求「四周各 8px」，不能只看宽，四边都要量 */
      const insets = (loc: typeof detail) =>
        loc.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return {
            left: Math.round(r.left),
            right: Math.round(window.innerWidth - r.right),
            top: Math.round(r.top),
            bottom: Math.round(window.innerHeight - r.bottom),
          };
        });

      // 普通形态：站点外壳都在，容器把「顶栏 57 + 页脚 65」那一截让出去
      await expect(header).toBeVisible();
      await expect(pageHeader).toBeVisible();
      await expect(footer).toBeVisible();
      await expect(page.locator("html")).not.toHaveAttribute("data-mail-focus", ".*");
      const normalPageH = await heightOf(pageBox);
      const normalPageW = await widthOf(pageBox);
      const normalShellW = await widthOf(shellBox);
      const normalDetail = await heightOf(detail);
      const normalDetailW = await widthOf(detail);
      expect(normalPageH, "普通形态容器 = 视口 − 顶栏 − 页脚").toBeLessThan(900);
      expect(normalPageW, "普通形态 = 站点标准列 max-w-6xl").toBeLessThanOrEqual(1152);
      expect(normalShellW, "普通形态面板区 = 标准列 − 左右内边距").toBe(normalPageW - 48);

      // 开关在中缝上（「全屏查看」那枚再往上一格），不在操作栏里
      await expect(page.locator('[data-slot="mail-focus-mode"]')).toHaveAttribute(
        "aria-label",
        "专注模式",
      );
      await expect(
        page.locator('[data-slot="message-actions"]').getByRole("button", { name: "专注模式" }),
      ).toHaveCount(0);

      await page.getByRole("button", { name: "专注模式" }).click();

      // 站点外壳整块让开（顶栏 / 页脚 / 页头 / 浮动导航钮）
      await expect(page.locator("html")).toHaveAttribute("data-mail-focus", "");
      await expect(header).toBeHidden();
      await expect(footer).toBeHidden();
      await expect(pageHeader).toBeHidden();
      await expect(page.locator('[data-slot="nav-fab"]')).toBeHidden();

      // 容器吃满视口（3.5rem + 4.0625rem 那两截作废）、详情栏跟着长高一大截
      await expect.poll(() => heightOf(pageBox)).toBeGreaterThan(normalPageH + 100);
      const focusPageH = await heightOf(pageBox);
      expect(Math.abs(focusPageH - 900), `专注模式下容器 = 100dvh（实测 ${focusPageH}）`).toBeLessThanOrEqual(2);
      expect(await heightOf(detail), "详情栏应高出一大截").toBeGreaterThan(normalDetail + 150);
      // ⚠ 2026-10-26 用户要求：横向也占满（解除 max-w-6xl），但四周保留 0.5rem 外边距
      expect(await widthOf(pageBox), "专注模式容器 = 满视口宽").toBe(1280);
      expect(await widthOf(shellBox), "面板区 = 视口 − 16px（四周各 8px）").toBe(1280 - 16);
      expect(await insets(shellBox), "专注模式四周留白各 8px").toEqual({
        left: 8,
        right: 8,
        top: 8,
        bottom: 8,
      });
      expect(await widthOf(detail), "详情栏应跟着变宽（解除 max-w-6xl）").toBeGreaterThan(
        normalDetailW + 100,
      );
      // 左栏**还在**：收左栏是「全屏查看」的事，两个开关各管各的
      await expect(list).toBeVisible();

      // 两个开关可以同时开：全屏查看（收左栏）叠在专注模式上
      await page.getByRole("button", { name: "全屏查看" }).click();
      await expect(list).toBeHidden();
      await page.keyboard.press("Escape");

      // Esc 一次全还原
      await expect(list).toBeVisible();
      await expect(page.locator("html")).not.toHaveAttribute("data-mail-focus", ".*");
      await expect(header).toBeVisible();
      await expect(pageHeader).toBeVisible();
      await expect(footer).toBeVisible();
      expect(await heightOf(pageBox), "退出专注模式后容器高度复位").toBe(normalPageH);
      expect(await widthOf(pageBox), "退出专注模式后容器宽度复位（回到 max-w-6xl）").toBe(
        normalPageW,
      );
      expect(await widthOf(shellBox), "退出专注模式后面板区宽度也复位").toBe(normalShellW);
      await expect(page.getByRole("button", { name: "专注模式" })).toBeVisible();

      // ④ 按「关闭」回列表：**开关还在（列表页也有）、模式还开着**（2026-10-16 第二轮）
      await page.getByRole("button", { name: "专注模式" }).click();
      await expect(page.locator("html")).toHaveAttribute("data-mail-focus", "");
      await page.getByRole("button", { name: "关闭", exact: true }).click();
      await expect(page).toHaveURL(/\/mail(\?|$)/);
      await expect(page.locator('[data-slot="mail-focus-mode"]')).toHaveAttribute(
        "aria-label",
        "退出专注模式",
      );
      await expect(header).toBeHidden();
      await expect(pageHeader).toBeHidden();
      // 全屏查看**相反**：左栏收起只属详情页（列表页没有「列表可收」），也不持久化
      await expect(page.locator('[data-slot="mail-pane-fullscreen"]')).toHaveCount(0);

      // ⑤ 刷新仍在：写的是 localStorage（首帧内联脚本在 paint 前就挂好属性，不闪外壳）
      await page.reload();
      await expect(page.locator('[data-slot="mail-focus-mode"]')).toHaveAttribute(
        "aria-label",
        "退出专注模式",
      );
      await expect(header).toBeHidden();
      const reloadPageH = await heightOf(pageBox);
      expect(
        Math.abs(reloadPageH - 900),
        `刷新后仍是专注形态（容器 = 100dvh，实测 ${reloadPageH}）`,
      ).toBeLessThanOrEqual(2);

      // ⑥ 列表页也能用 Esc 退出（监听器 2026-10-16 从详情页上移到 MailShell），且要落盘
      await page.keyboard.press("Escape");
      await expect(page.locator("html")).not.toHaveAttribute("data-mail-focus", ".*");
      await expect(header).toBeVisible();
      await expect(pageHeader).toBeVisible();

      /**
       * ⚠ 回归钉（2026-10-26 用户报「邮箱页悬浮导航钮有时错位」）：
       *   专注模式把页脚 `display:none` 期间，浮动钮若仍按页脚 rect（全为 0）算避让，
       *   会得出最大上移量、把自己顶到屏幕顶部；而宽屏邮箱页整页锁高、不产生 window
       *   scroll，退出专注模式后**再没有任何一次校正**，于是它一直挂在右上角。
       *   判据只看用户能看见的结果：退出后它得回到右下角（不在上半屏），且不压住页脚。
       *   ⚠ 位置带 200ms 过渡 → 用 poll 等落地，别读中间帧。
       */
      const fab = page.locator('[data-slot="nav-fab"]');
      await expect(fab).toBeVisible();
      // ⚠ 位置有 200ms 过渡：等「不压页脚」这个终态落地，别读中间帧
      //   （刚退出时它先出现在未变换的位置，再花 200ms 上移到位）。
      await expect
        .poll(
          async () => {
            const f = await fab.boundingBox();
            const ft = await footer.boundingBox();
            return f && ft ? Math.round(f.y + f.height - ft.y) : -1;
          },
          { message: "浮动钮应停在页脚上方，不许压住页脚" },
        )
        .toBeLessThanOrEqual(0);
      const fabBox = (await fab.boundingBox())!;
      expect(fabBox.y, "退出专注模式后浮动钮应回到右下角（不许被顶到上半屏）").toBeGreaterThan(450);

      await page.reload();
      await expect(page.locator("html")).not.toHaveAttribute("data-mail-focus", ".*");
      await expect(header).toBeVisible();
    });

    test("写邮件：表单提交发出正确请求体", async ({ page }) => {
      const calls = { flags: [], send: [] as unknown[], delete: [] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail/compose");
      // ⚠ 正文框高度（2026-10-29 起是 CodeMirror contenteditable）：靠 compose-body 的
      //   `min-h-[25vh]` 撑住；改编辑器 / 表单布局时别把它删掉。
      const bodyBox = await page.locator("#mail-body").evaluate((el) => {
        const r = el.getBoundingClientRect();
        return { h: r.height, vh: window.innerHeight };
      });
      expect(
        bodyBox.h,
        "正文框高度应约为视口 1/4（min-h-[25vh]），不能被 field-sizing-content 打回 64px",
      ).toBeGreaterThanOrEqual(bodyBox.vh * 0.22);
      await page.locator("#mail-to").fill("someone@example.org");
      await page.locator("#mail-subject").fill("测试主题");
      // Markdown：粗体 + 链接 → 发送的 html 应已渲染，text 是渲染后的纯文本
      await page.locator("#mail-body").fill("**粗体** 和 [链接](https://example.com)");
      // 发件人显式选（裸「写邮件」不预选，见下方「默认发件人」用例）——就是下面断言的 acc1
      await pickSender(page, "me@mail.example.cn");
      await page.getByRole("button", { name: "发送" }).click();

      await expect.poll(() => calls.send.length).toBe(1);
      const sent = calls.send[0] as {
        accountId: string;
        to: string[];
        subject: string;
        text: string;
        html?: string;
      };
      expect(sent.accountId).toBe("acc1");
      expect(sent.to).toEqual(["someone@example.org"]);
      expect(sent.subject).toBe("测试主题");
      expect(sent.text).toContain("粗体");
      expect(sent.text).not.toContain("**");
      expect(sent.html).toContain("<strong>粗体</strong>");
      expect(sent.html).toContain('href="https://example.com"');
      await expect(page).toHaveURL(/\/mail(\?[^/]*)?$/); // ⚠ tab 落进 URL 后可能带 ?view=…
    });

    /**
     * 默认发件人（2026-10-16 用户要求：「点击写邮件时，应该优先以当前选择的账号作为发件人」；
     * 2026-10-17 收紧：「邮箱页面在选择『全部账号』时点击『写邮件』，不应该有默认发件人」）：
     * ① 左栏筛着某个账号 → 入口链接带 `?from=<id>`，写信页发件人默认选它，**左栏联系人面板
     *   也直接落在这个账号的联系人档**（2026-10-17 用户要求：「在选择具体账号时点击『写邮件』，
     *   也应该默认显示具体账号的联系人」）；
     * ② 「全部账号」→ 不带参数 → **没有默认发件人**（下拉显示「选择发件人」、发送灰着），
     *   联系人面板留在「全部联系人」；
     * ③ 详情页的回复 / 转发带**这封信副本所属账号**（与页内快速回复同一口径）。
     *
     * ⚠ 只在**默认值**这个层面上断言：草稿里存过账号时以草稿为准（写信页 `prev ||` 的写法），
     *   手动换过账号也不该被覆盖。
     */
    test("写邮件默认发件人：跟随左栏当前账号；回复 / 转发跟随原信账号", async ({ page }) => {
      const calls = { flags: [] as unknown[], send: [], delete: [] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await page.setViewportSize({ width: 1280, height: 900 });
      await gotoReady(page, "/mail");
      // 只取左栏工具栏里那枚（详情页的「回复」也指向 /mail/compose）
      const composeLink = page.locator('[data-slot="mail-list-column"] a[href*="/mail/compose"]');

      // ① 「全部账号」：入口不带参数
      await expect(composeLink).toHaveAttribute("href", /^\/mail\/compose$/);

      // 切到「学校」（acc2）→ 入口带上它，写信页发件人默认就是它
      await page.getByRole("button", { name: "按账号筛选" }).click();
      await page.getByRole("menuitem", { name: /学校/ }).click();
      await expect(composeLink).toHaveAttribute("href", /\/mail\/compose\?from=acc2$/);
      await composeLink.click();
      await expect(page).toHaveURL(/\/mail\/compose\?from=acc2$/);
      await expect(page.locator("#mail-from")).toContainText("ysy@edu.example.cn");
      // 左栏联系人面板也直接落在「学校的联系人」档（2026-10-17 用户要求）——
      // 只认可见的 [data-slot="account-label"]：触发器里还有一份不可见的测量探针，
      // 直接对按钮 toContainText 会被探针"蒙"过
      await expect(
        page.getByRole("button", { name: "按账号筛选" }).locator('[data-slot="account-label"]'),
      ).toContainText("学校的联系人");

      // ② 整页重载回「全部账号」→ 不带参数，写信**不预选**发件人（2026-10-17 用户要求）
      await gotoReady(page, "/mail");
      await expect(composeLink).toHaveAttribute("href", /^\/mail\/compose$/);
      await composeLink.click();
      await expect(page.locator("#mail-from")).toContainText("选择发件人");
      await expect(page.getByRole("button", { name: "发送" })).toBeDisabled();
      // 没有入口账号就别替用户收窄范围：联系人面板留在「全部联系人」
      await expect(
        page.getByRole("button", { name: "按账号筛选" }).locator('[data-slot="account-label"]'),
      ).toContainText("全部联系人");
      // 显式选一个 → 按钮解禁（发件人是「以谁的身份发信」，选了才算数）
      await pickSender(page, "me@mail.example.cn");
      await expect(page.getByRole("button", { name: "发送" })).toBeEnabled();

      // ③ 回复 / 转发：带上这封信副本所属账号（w02 只在 acc2 有一份）
      await gotoReady(page, "/mail");
      await page.locator('[data-slot="mail-list"] > li').nth(2).locator("[data-mail-row]").click();
      await expect(page).toHaveURL(/\/mail\/message\//);
      const actions = page.locator('[data-slot="message-actions"]');
      await expect(actions.locator('a[href*="replyTo="]')).toHaveAttribute("href", /from=acc2/);
      await expect(actions.locator('a[href*="forward="]')).toHaveAttribute("href", /from=acc2/);
      // 点进去真的落在 acc2 上
      await actions.locator('a[href*="forward="]').click();
      await expect(page.locator("#mail-from")).toContainText("ysy@edu.example.cn");
    });

    /**
     * 左栏联系人档跟随**发件人**（2026-10-29 用户要求）：
     * 「当我选择好发件人账号时，左侧区的联系人只应该显示该账号下的联系人」。
     * 与入口 `?from=`（只决定初值）分开：换发件人 → 广播 → 面板切档。
     */
    test("写邮件：左栏联系人档跟随发件人账号", async ({ page }) => {
      const calls = { flags: [] as unknown[], send: [], delete: [] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail/compose");
      const accountLabel = page
        .getByRole("button", { name: "按账号筛选" })
        .locator('[data-slot="account-label"]');
      // 没选发件人 → 全部联系人（张老师属于 acc1，此时可见）
      await expect(accountLabel).toContainText("全部联系人");
      await expect(page.locator('[data-slot="contacts-pane-known"]')).toContainText("张老师");

      // 换成「学校」（acc2）→ 档位跟着换，acc1 的张老师不再出现
      await pickSender(page, "ysy@edu.example.cn");
      await expect(accountLabel).toContainText("学校的联系人");
      await expect(page.locator('[data-slot="contacts-pane-known"]')).not.toContainText("张老师");

      // 换回 acc1 → 切回来
      await pickSender(page, "me@mail.example.cn");
      await expect(accountLabel).toContainText("主账号的联系人");
      await expect(page.locator('[data-slot="contacts-pane-known"]')).toContainText("张老师");
    });

    /**
     * 切换 tab 与右栏详情的联动（2026-10-29 用户要求）：
     * ① 正在看的邮件不属于新 tab → 右栏回到占位；
     * ② Ctrl+Z 回到上一封看过的邮件，并把 tab 一起切回去。
     */
    test("切换 tab 关闭不属于该 tab 的详情；Ctrl+Z 连 tab 一起返回", async ({ page }) => {
      const calls = { flags: [] as unknown[], send: [], delete: [] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail?view=sent");
      const rows = page.locator('[data-slot="mail-list"] > li');
      await expect(rows.first()).toBeVisible();
      await rows.first().locator("[data-mail-row]").click();
      await expect(page).toHaveURL(/\/mail\/message\/.+\?view=sent$/);

      // 切到「收件」：这封是发件，不属于新 tab → 详情关闭
      await page.getByRole("tab", { name: "收件", exact: true }).click();
      await expect(page).toHaveURL(/\/mail\?view=received$/);
      await expect(page.getByText("选择一封邮件", { exact: true })).toBeVisible();

      // Ctrl+Z：回到刚才那封，并切回「发件」
      await page.keyboard.press("Control+z");
      await expect(page).toHaveURL(/\/mail\/message\/.+\?view=sent$/);
      await expect(
        page.getByRole("tab", { name: "发件", exact: true }),
      ).toHaveAttribute("aria-selected", "true");
    });

    /**
     * 临时发件人姓名（2026-10-16 用户要求）：「在给不同的人发件时，我的身份自述可能有变化」。
     * 入口 = 发件人行的「显示名」chip（与「抄送 / 密送」同一套语言：chip 展开对应行），
     * 只作用于**本封**——请求体带 `fromName`，账号级设置（`PUT /accounts`）一次也不发。
     */
    test("写邮件：显示名只作用于本封（请求体带 fromName，账号设置不动）", async ({ page }) => {
      const calls = { flags: [] as unknown[], send: [], delete: [], accounts: [] as unknown[], drafts: [] as unknown[] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail/compose");
      // ⚠ 裸「写邮件」不预选发件人（2026-10-17）：本用例断言的是**本封署名**，先选个发件人
      await pickSender(page, "me@mail.example.cn");
      // 默认收起（与「抄送 / 密送」同构：行不渲染，不是隐藏）
      await expect(page.locator('[data-slot="compose-from-name-row"]')).toHaveCount(0);

      await page.getByRole("button", { name: "显示名", exact: true }).click();
      const nameRow = page.locator('[data-slot="compose-from-name-row"]');
      await expect(nameRow).toBeVisible();
      await page.locator("#mail-from-name").fill("Yu Shaoyuan");
      // 发件人下拉就地显示「本封实际会发出的名字」——所见即收件人所见
      await expect(page.locator("#mail-from")).toContainText("Yu Shaoyuan<me@mail.example.cn>");

      await page.locator("#mail-to").fill("someone@example.org");
      await page.locator("#mail-subject").fill("临时署名");
      await page.locator("#mail-body").fill("正文");
      // 草稿也带临时署名（写一半离开再回来，署名还在）——顺便等它落盘，
      // 否则下一封信的找回逻辑没东西可找
      await expect
        .poll(() => (calls.drafts.at(-1) as { body?: { fromName?: string } })?.body?.fromName)
        .toBe("Yu Shaoyuan");
      await page.getByRole("button", { name: "发送" }).click();

      await expect.poll(() => calls.send.length).toBe(1);
      expect((calls.send[0] as { fromName?: string }).fromName).toBe("Yu Shaoyuan");
      // 账号级设置没被碰过（一封信的署名不该顺手改账号）
      expect(calls.accounts).toHaveLength(0);

      // 清空 = 回落账号自己的发件人姓名（不是「无名字」）：请求体里就不带 fromName。
      // ⚠ 2026-10-17 起裸「写邮件」不再找回旧草稿（见「写邮件：裸『写邮件』不找回草稿箱里的
      //   新建草稿」用例），所以这里从**草稿箱那封**显式进入（`?draft=<id>`）——顺带钉住
      //   「草稿带着临时署名时，显示名行自动展开」（不展开的话内容会藏在收起行里）。
      //   本用例刚发出去的那封就是它的第一封草稿：draft-1（桩里 /send 不删草稿）。
      await gotoReady(page, "/mail/compose?draft=draft-1");
      await expect(page.locator("#mail-from-name")).toHaveValue("Yu Shaoyuan");
      await page.locator("#mail-from-name").fill("   ");
      await page.getByRole("button", { name: "发送" }).click();
      await expect.poll(() => calls.send.length).toBe(2);
      expect((calls.send[1] as { fromName?: string }).fromName).toBeUndefined();
      expect(calls.accounts).toHaveLength(0);
    });

    test("删除：确认弹窗后对该消息的全部副本发出删除", async ({ page }) => {
      const calls = { flags: [] as unknown[], send: [], delete: [] as unknown[] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      // 打开多副本消息（第 4 条）
      await page.locator('[data-slot="mail-list"] > li').nth(3).locator("[data-mail-row]").click();
      await expect(page).toHaveURL(/\/mail\/message\//);
      await page.getByRole("button", { name: "删除" }).first().click();

      // 确认弹窗出现，确认后才真正删除
      const dialog = page.locator('[data-slot="confirm-dialog"]');
      await expect(dialog).toBeVisible();
      await dialog.getByRole("button", { name: "删除" }).click();

      await expect.poll(() => calls.delete.length).toBe(1);
      const body = calls.delete[0] as { copies: { accountId: string; folder: string; uid: number }[] };
      expect(body.copies.length).toBe(2);
      await expect(page).toHaveURL(/\/mail(\?[^/]*)?$/); // ⚠ tab 落进 URL 后可能带 ?view=…
    });

    /**
     * 标为垃圾（2026-10-07 二次定稿、文案随后缩写）：文件夹视图删除后，详情页只留这一个
     * 整理动作——菜单式「移动」是盲选（搬过去再也看不见），而垃圾邮件有明确语义，且目标
     * 文件夹由服务端自己在该账号上探测（`to` 给的是特殊用途记号 `\Junk`，不是路径）。
     */
    test("标为垃圾：详情页只发一个 \\Junk 记号，服务端认文件夹", async ({ page }) => {
      const calls = { flags: [] as unknown[], send: [], delete: [] as unknown[], move: [] as unknown[] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      // 收件视图 4 行 = w04 / w03 / w02 / w01（按日期倒序），故 nth(3) = w01「面试通知」——
      // 它是**唯一在 acc1 / acc2 各有一份副本**的那封，正好验「所有副本一起交给后端」
      await page.locator('[data-slot="mail-list"] > li').nth(3).locator("[data-mail-row]").click();
      await expect(page).toHaveURL(/\/mail\/message\//);

      // 「移动」下拉已删（连同它的菜单项）；工具栏只有这一枚按钮
      await expect(page.getByRole("button", { name: "移动", exact: true })).toHaveCount(0);
      // ⚠ 限定在详情动作栏里点：列表悬浮操作条现在**也有**一枚「标为垃圾」
      //   （2026-10-10 第七轮用户要求），不限定会撞到 strict mode
      await page.locator('[data-slot="message-actions"]').getByRole("button", { name: "标为垃圾", exact: true }).click();

      await expect.poll(() => calls.move.length).toBe(1);
      const body = calls.move[0] as { copies: { accountId: string; folder: string }[]; to: string };
      // 目标是**记号**而不是路径：前端不再需要知道各家的垃圾文件夹叫什么
      expect(body.to).toBe("\\Junk");
      // 一封邮件的**所有副本**原样交给后端（红线 8）——哪个账号没有垃圾文件夹，
      // 由服务端跳过并在 `skipped` 里回报 reason，不阻断另一个账号
      expect(body.copies.map((c) => c.accountId).sort()).toEqual(["acc1", "acc2"]);
      await expect(page).toHaveURL(/\/mail(\?[^/]*)?$/); // ⚠ tab 落进 URL 后可能带 ?view=…
    });

    /**
     * 多选批量操作（2026-10-07）：此前只有「全部标为已读」一个批量动作，逐封操作在手机上
     * 尤其难（行内动作是 hover-only）。批量标记走 messageIds 口径，删除复用副本数组。
     * ⚠ 入口 = **行内悬浮气泡栏**里那枚「选择」（`aria-label="选择"`，2026-10-08 从工具栏
     *   行 1 搬过去的）；出口 = **批量条最右端**那枚 ✕「退出多选」（单实例），
     *   另有隐式出口：点列表空白处、按 Esc。
     * ⚠ 入口按钮**每行一枚**、且 hover 之前是 `display:none`（`group-hover/row:flex`）：
     *   必须 `hover()` 那一行、再在**该行内**取按钮。整页
     *   `getByRole("button", { name: "选择" })` 会命中多行（Playwright 严格模式直接报错），
     *   不 hover 就点则会因元素不可见而超时。
     * ⚠ 选中模式下**整条气泡栏不渲染**（2026-10-08 用户报障后定稿）——所以入口按钮在
     *   选中期间不可见，出口只认批量条那枚（行内挂「退出」会随行重复：桌面端焦点+悬停
     *   同时冒两枚、触屏端每行一枚）。
     */
    test("多选批量：状态化可用性 / 批量已读 / 全选 ⇄ 取消 / 批量删除（确认）/ 退出（批量条 ✕ 与点空白处）", async ({ page }) => {
      const calls = {
        flags: [] as unknown[],
        send: [],
        delete: [] as unknown[],
      };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      const rows = page.locator('[data-slot="mail-list"] > li');
      /** 进入选择模式：悬停该行 → 气泡栏现身 → 点里面的「选择」 */
      const enterSelectMode = async (li: Locator) => {
        await li.locator("[data-mail-row]").hover();
        await expect(li.locator('[data-slot="mail-row-actions"]')).toBeVisible();
        await li.getByRole("button", { name: "选择", exact: true }).click();
      };
      // 未进入选择模式：没有复选框、批量条不出现、气泡栏里是「选择」
      await expect(page.locator('[data-slot="mail-row-checkbox"]')).toHaveCount(0);
      await expect(page.locator('[data-slot="mail-batch-bar"]')).toHaveCount(0);
      // ⚠ 默认 tab = 全部（5 行）；本用例的计数都以「收件 4 行」为准，先切过去
      await page.getByRole("tab", { name: "收件", exact: true }).click();
      await expect(page.locator('[data-slot="mail-list"] > li')).toHaveCount(4);
      await rows.first().locator("[data-mail-row]").hover();
      await expect(
        rows.first().getByRole("button", { name: "选择", exact: true }),
      ).toBeVisible();
      await expect(page.locator('[data-slot="mail-row-actions"]')).toHaveCount(4);

      await enterSelectMode(rows.first());
      const bar = page.locator('[data-slot="mail-batch-bar"]');
      await expect(bar).toBeVisible();
      await expect(bar).toContainText("已选 0 封");
      await expect(page.locator('[data-slot="mail-row-checkbox"]')).toHaveCount(4);
      // 选中模式下行内气泡栏**整体不渲染**（用户 2026-10-08 报障：行内挂「退出」会重复）
      await rows.nth(1).locator("[data-mail-row]").hover();
      await expect(page.locator('[data-slot="mail-row-actions"]')).toHaveCount(0);
      // 批量条里没有「移动」（用户指定删除）；出口是它最右端那枚 ✕，且只有一枚
      await expect(bar.getByRole("button", { name: "移动", exact: true })).toHaveCount(0);
      await expect(bar.getByRole("button", { name: "退出多选" })).toHaveCount(1);

      // 按主题取两行（不依赖数组顺序）：w04 未读、w03 已读
      const unreadRow = rows.filter({ hasText: "Report with attachment" }).locator("[data-mail-row]");
      const readRow = rows.filter({ hasText: "HTML Newsletter" }).locator("[data-mail-row]");

      // 点两行 = 勾选两行（不跳转），计数与 aria-pressed 同步
      await unreadRow.click();
      await readRow.click();
      await expect(page).toHaveURL(/\/mail(\?[^/]*)?$/); // ⚠ tab 落进 URL 后可能带 ?view=…
      await expect(bar).toContainText("已选 2 封");
      await expect(unreadRow).toHaveAttribute("aria-pressed", "true");
      await expect(rows.nth(2).locator("[data-mail-row]")).toHaveAttribute("aria-pressed", "false");

      // 动作可用性跟着选中项的状态走（2026-10-07 用户指定）：全都已读 → 「标为已读」禁用，
      // 全都未读 → 「标为未读」禁用，混合选中 → 两个都可用
      const markRead = bar.getByRole("button", { name: "标为已读" });
      const markUnread = bar.getByRole("button", { name: "标为未读" });
      await expect(markRead).toBeEnabled(); // 此刻 = 未读 + 已读，混合
      await expect(markUnread).toBeEnabled();
      await unreadRow.click(); // 取消未读那封 → 只剩已读
      await expect(bar).toContainText("已选 1 封");
      await expect(markRead).toBeDisabled();
      await expect(markUnread).toBeEnabled();
      await unreadRow.click(); // 换回来
      await readRow.click(); // 取消已读那封 → 只剩未读
      await expect(markRead).toBeEnabled();
      await expect(markUnread).toBeDisabled();
      await readRow.click(); // 再选回已读那封 → 混合
      await expect(markRead).toBeEnabled();
      await expect(markUnread).toBeEnabled();

      // 批量标为已读：一次请求带两个 messageId（不是逐封两次）
      await markRead.click();
      await expect.poll(() => calls.flags.length).toBe(1);
      const flagsBody = calls.flags[0] as { messageIds: string[]; seen?: boolean };
      expect(flagsBody.messageIds.length).toBe(2);
      expect(flagsBody.seen).toBe(true);
      // 处理完清空选择
      await expect(bar).toContainText("已选 0 封");

      // 全选 → 计数 = 「全部匹配」的封数（列表只加载了 4 封，桩里两者相等）；
      // 再点一次 = 取消全选（同一个按钮，可访问名随状态变）
      await bar.getByRole("button", { name: "全选全部匹配（4 封）" }).click();
      await expect(bar).toContainText("已选 4 封");
      await bar.getByRole("button", { name: "取消全选" }).click();
      await expect(bar).toContainText("已选 0 封");
      await bar.getByRole("button", { name: "全选全部匹配（4 封）" }).click();
      await expect(bar).toContainText("已选 4 封");

      // 出口一：批量条最右端那枚 ✕「退出多选」（唯一一枚，单实例）
      await bar.getByRole("button", { name: "退出多选" }).click();
      await expect(page.locator('[data-slot="mail-batch-bar"]')).toHaveCount(0);
      await expect(page.locator('[data-slot="mail-row-checkbox"]')).toHaveCount(0);
      // 退出后行内气泡栏回来了（4 行 = 4 条）
      await expect(page.locator('[data-slot="mail-row-actions"]')).toHaveCount(4);

      // 隐式出口：点左栏的空白处
      // ⚠ **不能假设「最后一行下方有空白」**（原断言实测就红：4 行数据 + 批量条占位时列表
      //   正好填满滚区，最后一行的底边比滚区底边还低 134px）。取「工具栏块与批量条之间的
      //   行间隙」——它永远在，且命中的是挂着 onClick 的列表栏根元素（`mail-list-column`；
      //   面板自己的 padding 在那个根**之外**，点它不触发，见 onListBlankClick 注释）
      await enterSelectMode(rows.first());
      await expect(bar).toBeVisible();
      const barBox = (await bar.boundingBox())!;
      const blank = { x: barBox.x + 40, y: barBox.y - 8 };
      const hit = await page.evaluate(({ x, y }) => {
        const el = document.elementFromPoint(x, y);
        return { tag: el?.tagName ?? "(无)", slot: el?.getAttribute("data-slot") ?? "" };
      }, blank);
      expect(hit.slot, `空白点应命中列表栏根元素，实际命中 ${hit.tag}[${hit.slot}]`).toBe("mail-list-column");
      await page.mouse.click(blank.x, blank.y);
      await expect(page.locator('[data-slot="mail-batch-bar"]')).toHaveCount(0);
      await expect(page.locator('[data-slot="mail-row-checkbox"]')).toHaveCount(0);

      /**
       * 批量删除（⚠ 放在**最后**：它是乐观的，点确认那一刻那 4 行就没了——
       * 上面的两个出口都还要用这份列表）。
       */
      await enterSelectMode(rows.first());
      await expect(bar).toBeVisible();
      await bar.getByRole("button", { name: "全选全部匹配（4 封）" }).click();
      await expect(bar).toContainText("已选 4 封");
      await bar.getByRole("button", { name: "删除", exact: true }).click();
      const confirm = page.locator('[data-slot="confirm-dialog"]');
      await expect(confirm).toContainText("删除全部匹配的 4 封邮件？");
      // 确认按钮文案 = 传入的 confirmLabel（「删除」，不是默认的「确定」）
      await confirm.getByRole("button", { name: "删除" }).click();
      await expect.poll(() => calls.delete.length).toBe(1);
      const delBody = calls.delete[0] as { copies?: unknown[]; scope?: string };
      // 「全选」= 视图口径的全部匹配 → 走 scope（服务端现算），不再物化 copies
      expect(typeof delBody.scope).toBe("string");
      expect(delBody.copies).toBeUndefined();
      // 乐观（2026-10-10）：弹窗立刻关、选中项清空、那 4 行立刻消失，不等服务端
      // （桩也不会把数据变少）。选择模式本身留着——批量条退回「已选 0 封」。
      await expect(page.locator('[data-slot="confirm-dialog"]')).toHaveCount(0);
      await expect(rows).toHaveCount(0, { timeout: 1500 });
      await expect(bar).toContainText("已选 0 封");
    });

    /**
     * 「全选」= 当前筛选范围内**全部匹配**（2026-10-11 用户要求），不是「已加载的那几页」。
     *
     * 范围数字来自 `GET /messages/count`（与 `/messages` 同一套参数）。桩里把它盖成
     * 12 / 25，模拟「匹配的比加载出来的多」——真实的邮箱里这是常态（列表一页只给 50 封）。
     * 两件事必须锁住：① 标记走 `scope`，不再物化 `messageIds`（没加载出来的那些物化不出来）；
     * ② 删除有 20 封上限，超了按钮变灰且**可访问名说明原因**（不是静默禁用）。
     */
    test("多选：全选按「全部匹配」执行（标记走 scope），超过 20 封时删除按钮变灰", async ({ page }) => {
      /** `matchCount` 留空 = 用桩算出的条数（见空范围串那一段），后面两段各自覆盖它 */
      const calls: { flags: unknown[]; send: unknown[]; delete: unknown[]; matchCount?: number } = {
        flags: [],
        send: [],
        delete: [],
      };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      const rows = page.locator('[data-slot="mail-list"] > li');
      const bar = page.locator('[data-slot="mail-batch-bar"]');
      /** 进入选择模式：悬停该行 → 气泡栏现身 → 点里面的「选择」（每行一枚，见上一条用例注释） */
      const enterSelectMode = async (li: Locator) => {
        await li.locator("[data-mail-row]").hover();
        await expect(li.locator('[data-slot="mail-row-actions"]')).toBeVisible();
        await li.getByRole("button", { name: "选择", exact: true }).click();
      };

      /**
       * ⚠ **先测默认 tab**（全部 + 全部账号 + 无筛选）——此时范围串是**空串**。
       * 空串曾被当成「列表还没加载」，于是真实界面上点了全选后一直显示「已选 0 封」、
       * 连删除/标记都跟着变灰（2026-10-11 用户截图报障）。只测带筛选的路径
       * （`direction=received`…）恰好漏掉了最常见的那一个视图。
       */
      await expect(rows).toHaveCount(5);
      await enterSelectMode(rows.first());
      await expect(bar).toBeVisible();
      await bar.getByRole("button", { name: "全选全部匹配（5 封）" }).click();
      await expect(bar).toContainText("已选 5 封");
      await bar.getByRole("button", { name: "标为已读" }).click();
      await expect.poll(() => calls.flags.length).toBe(1);
      // 空范围串要**真的发给服务端**（`scope: ""` = 不加任何参数 = 全部），不是省略字段
      expect(calls.flags[0]).toEqual({ scope: "", seen: true });

      // 切到「收件」，这一段用 12 > 已加载的 4 模拟「匹配的比看到的多」
      await bar.getByRole("button", { name: "退出多选" }).click();
      await page.getByRole("tab", { name: "收件", exact: true }).click();
      calls.matchCount = 12;
      await expect(rows).toHaveCount(4);
      await enterSelectMode(rows.first());
      await expect(bar).toBeVisible();
      calls.flags.length = 0;

      // 可访问名带上「全部匹配」的封数（12 > 已加载的 4 —— 范围不再等于看到的那几行）
      await bar.getByRole("button", { name: "全选全部匹配（12 封）" }).click();
      await expect(bar).toContainText("已选 12 封");
      /**
       * ⚠ 列表里已加载的行必须**显示为勾选**：它们确实在范围内（同一套筛选的前缀）。
       * 此前全选只改计数、不动行，界面上「已选 12 封」下面每一行都是空的——自相矛盾
       * （2026-10-11 用户截图报障：「UI 完全没有反映出来」）。
       */
      await expect(rows.locator('[data-mail-row][aria-pressed="true"]')).toHaveCount(4);

      // 删除的确认文案要点明**范围**（可能含没加载出来的那些）
      await bar.getByRole("button", { name: "删除", exact: true }).click();
      const confirm = page.locator('[data-slot="confirm-dialog"]');
      await expect(confirm).toContainText("删除全部匹配的 12 封邮件？");
      await confirm.getByRole("button", { name: "取消" }).click();
      await expect(page.locator('[data-slot="confirm-dialog"]')).toHaveCount(0);
      // 取消不发请求（"点了取消但请求已发出"是最坏的一种错觉）
      expect(calls.delete.length).toBe(0);

      /**
       * 点一行 = 把这一封从「全部匹配」里**排除**（Gmail 同款）：勾选态翻成未选、计数减一、
       * 批量条把排除数说出来。⚠ 排除名单必须发给服务端 —— 否则界面写着 11 封、实际动 12 封。
       */
      const firstRow = rows.first().locator("[data-mail-row]");
      await firstRow.click();
      await expect(firstRow).toHaveAttribute("aria-pressed", "false");
      await expect(bar).toContainText("已选 11 封");
      await expect(bar).toContainText("已排除 1 封");

      // 标记走 scope + exclude：body 里没有 messageIds（12 封里有 8 封根本没加载出来）
      await bar.getByRole("button", { name: "标为已读" }).click();
      await expect.poll(() => calls.flags.length).toBe(1);
      const flagsBody = calls.flags[0] as {
        messageIds?: unknown;
        scope?: string;
        exclude?: string[];
        seen?: boolean;
      };
      expect(flagsBody.messageIds).toBeUndefined();
      expect(flagsBody.scope).toBe("direction=received");
      expect(flagsBody.exclude).toHaveLength(1);
      expect(flagsBody.seen).toBe(true);
      // 处理完退出「全部匹配」模态
      await expect(bar).toContainText("已选 0 封");

      // 超过 20 封上限 → 删除按钮变灰，且可访问名直接说明原因
      await bar.getByRole("button", { name: "退出多选" }).click();
      calls.matchCount = 25;
      await enterSelectMode(rows.first());
      await bar.getByRole("button", { name: "全选全部匹配（25 封）" }).click();
      await expect(bar).toContainText("已选 25 封");
      await expect(bar.getByRole("button", { name: "一次最多删除 20 封" })).toBeDisabled();
      // 上限只管删除：标记照常可用（清未读是日常动作，不该被它连坐）
      await expect(bar.getByRole("button", { name: "标为已读" })).toBeEnabled();
    });

    /**
     * 行内气泡栏的可见性（2026-10-10 第十一轮用户截图报障）：
     * 「在列表里对一封邮件做过操作之后，把鼠标悬浮到另一封上 → 同时出现两条悬浮操作条」。
     * 根因不是重复渲染，而是**显现条件写成了 `group-focus-within/row`**：鼠标点过的按钮
     * **仍持有焦点**（实测 `document.activeElement` 就是那一行的按钮，且它
     * `matches(":focus-visible") === false`），于是那一行的气泡栏被焦点**钉在屏幕上**，
     * 和鼠标所在那一行的那条并存。修法 = 条件换成 `:focus-visible`（键盘 Tab 进某一行时
     * 按钮正是 `:focus-visible`，气泡栏照旧现身，可达性不变）。
     * 契约：① 同一时刻**最多一条**可见；② 点过某行的动作后鼠标移到另一行，只剩新那一行那条；
     * ③ 键盘路径不回归。⚠ 用「可见条数」而不是元素个数断言——每条气泡栏**始终在 DOM 里**
     * （`display:none` 隐藏），个数永远是行数。
     */
    test("行内气泡栏：点过某行动作后鼠标移到另一行只剩一条可见（焦点不钉住气泡栏）", async ({ page }) => {
      const calls = { flags: [] as unknown[], send: [], delete: [] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      const rows = page.locator('[data-slot="mail-list"] > li');
      /** 可见气泡栏所在行号（`display:none` 的不算）——同时出现两条就是用户报的重复 */
      const visibleBarRows = () =>
        page
          .locator('[data-slot="mail-row-actions"]')
          .evaluateAll((els) =>
            els.map((el, i) => (getComputedStyle(el).display === "none" ? -1 : i)).filter((i) => i >= 0),
          );

      await page.getByRole("tab", { name: "收件", exact: true }).click();
      await expect(rows).toHaveCount(4);
      expect(await visibleBarRows()).toEqual([]);

      // 悬浮第 1 行 → 只有它那一条现身
      await rows.first().locator("[data-mail-row]").hover();
      await expect.poll(visibleBarRows).toEqual([0]);

      // 在这一行上做一个真实动作（加星标）。⚠ 同时锁住**根因成立**：点完按钮焦点仍留在
      // 那一行的按钮上、且不是 `:focus-visible`——`focus-within` 时代正是它把气泡栏钉住
      await rows.first().getByRole("button", { name: "加星标", exact: true }).click();
      await expect.poll(() => calls.flags.length).toBe(1);
      expect(
        await page.evaluate(() => {
          const a = document.activeElement as HTMLElement | null;
          const li = a?.closest("li") ?? null;
          const list = [...document.querySelectorAll('[data-slot="mail-list"] > li')];
          return { inRow: li ? list.indexOf(li) : -1, focusVisible: !!a?.matches(":focus-visible") };
        }),
      ).toEqual({ inRow: 0, focusVisible: false });

      // 鼠标移到第 3 行：**只剩第 3 行那一条**（第 1 行那条必须随焦点一并退场）
      await rows.nth(2).locator("[data-mail-row]").hover();
      await expect.poll(visibleBarRows).toEqual([2]);

      // 键盘路径不回归：Tab 到某一行（`:focus-visible`）→ 该行气泡栏现身。
      // ⚠ 只能用真键盘 Tab：`element.focus()` 在 Chrome 里**不会**命中 `:focus-visible`
      //   （实测），拿它当键盘路径是假到达；循环上限 60 覆盖页头那些 tab stop
      await page.mouse.move(2, 2);
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.());
      let focusedRow = -1;
      for (let i = 0; i < 60 && focusedRow < 0; i++) {
        await page.keyboard.press("Tab");
        focusedRow = await page.evaluate(() => {
          const a = document.activeElement as HTMLElement | null;
          if (!a?.matches("[data-mail-row]")) return -1;
          return [...document.querySelectorAll('[data-slot="mail-list"] > li')].indexOf(a.closest("li")!);
        });
      }
      expect(focusedRow, "60 次 Tab 内应能聚焦到列表里的某一行").toBeGreaterThanOrEqual(0);
      await expect.poll(visibleBarRows).toEqual([focusedRow]);

      // 焦点退场后不残留（否则又回到「两条并存」那条路）
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.());
      await expect.poll(visibleBarRows).toEqual([]);
    });

    /**
     * 详情页操作栏（2026-10-07 用户验收反馈，两轮定稿）：
     * ① 低频的「原始邮件 / 打印」收进「更多」菜单，而**「更多」固定在这一行最左端**
     *    （用户明确否掉「放主题行那种别的行」；放最左还有个好处：宽屏下这一端本来是空的，
     *    不吃右组那 ~620px 的宽度预算）；
     * ② 「回复全部」并进「回复」右侧的下拉（分裂按钮，见回复用例）；
     * ③ 整行必须一行放下——加按钮前先量宽度。
     */
    test("详情页操作栏：1280 宽下一行放下；「关闭」「更多」排最左、低频动作在菜单里", async ({ page }) => {
      const calls = { flags: [] as unknown[], send: [], delete: [] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await page.setViewportSize({ width: 1280, height: 900 });
      await gotoReady(page, "/mail");
      await page.locator('[data-slot="mail-list"] > li').nth(0).locator("[data-mail-row]").click();
      await expect(page).toHaveURL(/\/mail\/message\//);

      const bar = page.locator('[data-slot="message-actions"]');
      // ⚠ 工具栏要点开邮件之后才渲染，而 `evaluateAll` 不自动重试——不等它出现就会量到空集
      await expect(bar.getByRole("button", { name: "更多" })).toBeVisible();
      // 判据是「可见动作的垂直位置只有一组」（同排 = 一行），不锁具体坐标：
      // 换字号 / 换行高都不会误报，多摆一个按钮立刻红
      const tops = await bar.locator("a, button").evaluateAll((els) =>
        els.filter((el) => el.checkVisibility()).map((el) => Math.round(el.getBoundingClientRect().top)),
      );
      expect(tops.length, "操作栏应有动作").toBeGreaterThan(3);
      expect(new Set(tops).size, "操作栏应只有一行").toBe(1);

      // 两个低频动作不在操作栏里（它们是菜单项，不是按钮）
      await expect(bar.getByRole("button", { name: "打印" })).toHaveCount(0);
      await expect(bar.getByRole("button", { name: "原始邮件" })).toHaveCount(0);
      await expect(bar.getByRole("button", { name: "标为垃圾", exact: true })).toBeVisible();
      await expect(bar.getByRole("button", { name: "移动", exact: true })).toHaveCount(0);

      // 「关闭」「更多」在操作栏里、排最左。⚠ 2026-10-15：这句断言原为「『更多』是最左」
      // （2026-10-07 用户指定）——2026-10-14 第七轮用户又定「关闭」进操作栏、在「更多」
      // 左边（第一枚），旧断言从此恒红；现改为：最左 = 「关闭」，次左 = 「更多」
      const more = bar.getByRole("button", { name: "更多" });
      await expect(more).toHaveCount(1);
      const close = bar.getByRole("button", { name: "关闭", exact: true });
      await expect(close, "窄屏不渲染关闭按钮（hidden lg:inline-flex），本用例在 1280 下跑").toBeVisible();
      const xs = await bar.locator("a, button").evaluateAll((els) =>
        els.filter((el) => el.checkVisibility()).map((el) => Math.round(el.getBoundingClientRect().x)),
      );
      const [leftmost, secondLeftmost] = [...xs].sort((a, b) => a - b);
      const closeBox = (await close.boundingBox())!;
      const moreBox = (await more.boundingBox())!;
      expect(Math.round(closeBox.x), "「关闭」应是最左端那个动作").toBe(leftmost);
      expect(Math.round(moreBox.x), "「更多」应紧随「关闭」之后").toBe(secondLeftmost);

      // 收在「更多」菜单里
      await more.click();
      const menu = page.locator('[data-slot="dropdown-menu-content"]');
      await expect(menu.getByRole("menuitem", { name: "原始邮件" })).toBeVisible();
      await expect(menu.getByRole("menuitem", { name: "打印" })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(menu).toHaveCount(0);

      // 空间不够时**只留图标**（2026-10-07 用户指定，容器查询 @min-[36rem]）：
      // 1024 视口下详情栏只有 ~494px，标签整条隐藏、按钮缩到 36px，但名字仍在 aria-label
      // 里（display:none 的文本不进可访问名），且整行必须仍是一行
      const seen = bar.getByRole("button", { name: "标为未读" });
      await expect(seen.locator("span")).toBeVisible(); // 宽窗：文字在
      await page.setViewportSize({ width: 1024, height: 900 });
      await expect(seen.locator("span")).toBeHidden(); // 窄窗：只剩图标
      await expect(seen, "图标态下按钮仍有可访问名").toBeVisible();
      const narrowTops = await bar.locator("a, button").evaluateAll((els) =>
        els.filter((el) => el.checkVisibility()).map((el) => Math.round(el.getBoundingClientRect().top)),
      );
      expect(new Set(narrowTops).size, "图标态也必须一行放下").toBe(1);
      await page.setViewportSize({ width: 1280, height: 900 });
    });

    test("打印：详情页有打印入口；打印规则只保留邮件本体", async ({ page }) => {
      const calls = { flags: [] as unknown[], send: [], delete: [] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      await page.locator('[data-slot="mail-list"] > li').nth(0).locator("[data-mail-row]").click();
      await expect(page).toHaveURL(/\/mail\/message\//);

      // 入口在「更多」菜单里（点击会调 window.print()——桩掉它，别真弹打印对话框）。
      // 桩里顺手记录 print() 那一刻的 DOM 状态：那就是浏览器拿去打印的快照
      // （`html.dark` 必须已被摘掉、标题必须是邮件主题，否则深色主题会印成白纸白字、
      //   存 PDF 的文件名会是「邮件」）。
      await page.evaluate(() => {
        (window as unknown as { __printed?: number }).__printed = 0;
        window.print = () => {
          const w = window as unknown as { __printed?: number; __snap?: unknown };
          w.__printed! += 1;
          const band = document.querySelector<HTMLElement>(".mail-body div[style]");
          w.__snap = {
            dark: document.documentElement.classList.contains("dark"),
            title: document.title,
            // 邮件自己画的深色块：不打印背景时白字会消失在白纸上，打印前必须就地改成浅底黑字
            band: band
              ? {
                  bg: getComputedStyle(band).backgroundColor,
                  fg: getComputedStyle(band).color,
                }
              : null,
          };
        };
      });
      await page.getByRole("button", { name: "更多" }).click();
      await page.getByRole("menuitem", { name: "打印" }).click();
      expect(await page.evaluate(() => (window as unknown as { __printed?: number }).__printed)).toBe(1);
      const snap = await page.evaluate(
        () =>
          (
            window as unknown as {
              __snap?: { dark: boolean; title: string; band: { bg: string; fg: string } | null };
            }
          ).__snap,
      );
      expect(snap?.dark, "打印快照不能带 dark 标记类（否则深色下印出白纸白字）").toBe(false);
      const subject = (await page.locator("h2").first().innerText()).trim();
      expect(snap?.title, "打印标题应换成邮件主题（打印页眉 / 存 PDF 的文件名）").toBe(subject);
      // 深色块就地改浅底黑字：判据用亮度（同样是 lab()/oklch() 解析问题，借 canvas 拿 sRGB）
      const bandLum = await page.evaluate((band) => {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 1;
        const ctx = canvas.getContext("2d")!;
        const lumOf = (color: string) => {
          ctx.fillStyle = color;
          ctx.fillRect(0, 0, 1, 1);
          const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
          return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
        };
        return { bg: lumOf(band!.bg), fg: lumOf(band!.fg) };
      }, snap?.band);
      expect(bandLum.bg, "深色底要改成浅色（否则关掉背景图形就是白纸白字）").toBeGreaterThan(0.8);
      expect(bandLum.fg, "浅底上的文字必须是深色").toBeLessThan(0.3);

      // 打印媒体的实际效果：工具栏 / 左栏列表 / 底栏 / 站点顶栏 / 「更多」按钮都不参与打印。
      // ⚠ 先把「更多」菜单在**屏幕媒体**下打开：菜单项是打印入口，而打印快照就发生在这个
      //   瞬间（菜单还没开始收起）——2026-10-08 用户正是这样在纸上印出了一份下拉菜单
      await page.getByRole("button", { name: "更多" }).click();
      await expect(page.locator('[data-slot="dropdown-menu-content"]')).toBeVisible();
      await page.emulateMedia({ media: "print" });
      await expect(page.locator('[data-slot="dropdown-menu-content"]')).toBeHidden();
      await expect(page.locator('[data-slot="message-actions"]')).toBeHidden();
      await expect(page.locator('[data-slot="mail-pane-list"]')).toBeHidden();
      await expect(page.locator('[data-slot="mail-statusbar"]')).toBeHidden();
      await expect(page.locator(".site-header")).toBeHidden();
      await expect(page.getByRole("button", { name: "更多" })).toBeHidden();
      // 「全屏查看」中缝把手与操作栏里的「关闭」都挂 data-print="hide"：纸上不要按钮
      await expect(page.getByRole("button", { name: "关闭", exact: true })).toBeHidden();
      await expect(page.getByRole("button", { name: "全屏查看" })).toBeHidden();
      // 正文仍然可见（打印的就是它）
      await expect(page.locator(".mail-body")).toBeVisible();
      // 被拦截的远程图片：纸上不留虚线空框；改成**打印用的**说明文案 + 去掉「显示图片」入口
      // （2026-10-08 用户报「打印渲染还有很多问题」后定的：读者要知道"这里少了几张图"）
      await expect(page.locator(".mail-body img[data-remote-src]")).toBeHidden();
      // 方向角标是屏幕上的识别辅助，纸上没有色彩语境（2026-10-15 头部重排轮：
      // 详情页头像已删——角标缩成名字前小图标、独立进流后自带 data-print="hide"）
      await expect(
        page.locator('[data-slot="mail-pane-detail"] [data-slot="mail-direction-badge"]'),
      ).toBeHidden();
      // 提示条在纸上压平成一行小字：虚线框印出来像一只"没填的输入框"
      const noticeBox = await page
        .locator('[data-slot="mail-remote-notice"]')
        .evaluate((el) => {
          const cs = getComputedStyle(el);
          return { border: parseFloat(cs.borderTopWidth), padding: parseFloat(cs.paddingLeft) };
        });
      expect(noticeBox.border, "拦截提示在纸上不要描边").toBe(0);
      expect(noticeBox.padding, "拦截提示在纸上不要内边距").toBe(0);
      await expect(page.getByRole("button", { name: "显示图片", exact: true })).toBeHidden();
      await expect(page.getByRole("button", { name: "图片显示选项", exact: true })).toBeHidden();
      await expect(page.getByText(/已拦截 \d+ 张外部图片/)).toBeHidden();
      await expect(page.getByText(/\d+ 张外部图片未随打印件输出/)).toBeVisible();
      await page.emulateMedia({ media: "screen" });
      await page.keyboard.press("Escape");
      // 回到屏幕上：提示条恢复成"防追踪"那句 + 「显示图片」按钮可用
      await expect(page.getByRole("button", { name: "显示图片", exact: true })).toBeVisible();
      await expect(page.getByText(/已拦截 \d+ 张外部图片/)).toBeVisible();
      // 附件在纸上是「内容」不是「按钮」（描边 / 图标去掉，只留文件名 + 大小）
      await page.emulateMedia({ media: "print" });
      const attach = page.locator('[data-slot="mail-pane-detail"] a[data-slot="button"]').first();
      if (await attach.count()) {
        const box = await attach.evaluate((el) => {
          const cs = getComputedStyle(el);
          return {
            border: parseFloat(cs.borderTopWidth),
            padding: parseFloat(cs.paddingLeft),
            icon: el.querySelector("svg") ? getComputedStyle(el.querySelector("svg")!).display : "none",
          };
        });
        expect(box.border, "附件在纸上不要描边").toBe(0);
        expect(box.icon, "附件在纸上不要下载图标").toBe("none");
      }
      await page.emulateMedia({ media: "screen" });
    });

    /**
     * 邮件正文的结构（2026-10-08 打印打磨）：Tailwind preflight 是给应用 UI 写的，
     * 会把 `ol/ul` 的列表符号、标题字号、段落间距、`<table border>` 的框线全部清零——
     * 邮件靠这些元素表达结构，不还原的话打印出来就是"一整块文字"。
     */
    test("正文：HTML 邮件的段落 / 标题 / 列表 / 表格边框要还原", async ({ page }) => {
      const calls = { flags: [] as unknown[], send: [], delete: [] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      await page.locator('[data-slot="mail-list"] > li').nth(0).locator("[data-mail-row]").click();
      await expect(page).toHaveURL(/\/mail\/message\//);
      // ⚠ 等正文挂上再量：`toHaveURL` 在路由一换就通过，而详情还要等一次取数 +
      //   （dev 下）路由首次编译——2026-10-10 实测过一次 `querySelector(".mail-body")`
      //   拿到 null 的偶发红（单跑必过）。等元素而不是等时间。
      await expect(page.locator(".mail-body")).toBeVisible();
      // 2026-11-06「有些场景显示效果还是不好」：动态插一张带 `td{float:left}` 的版式表
      // （阿里云登录提醒同款）。**不放进 MAIL_DETAIL_HTML**——那会让所有用例的正文都长
      // 一截，把「会话折叠优先于正文滚动」里靠像素判定的「装得下」边界挤破（实测连红）。
      await page.evaluate(() => {
        const table = document.createElement("table");
        table.innerHTML =
          '<tbody><tr><td width="40" style="float:left" data-probe="float-cell">L</td>' +
          '<td width="720" data-probe="main-cell">main column</td></tr></tbody>';
        document.querySelector(".mail-body")!.append(table);
      });
      await expect(page.locator('.mail-body [data-probe="main-cell"]')).toBeVisible();
      const shape = await page.evaluate(() => {
        const body = document.querySelector(".mail-body")!;
        const li = body.querySelector("li")!;
        const p = body.querySelector("p")!;
        const h2 = body.querySelector("h2")!;
        const td = body.querySelector("td")!;
        const layoutCell = body.querySelector('[data-probe="layout-cell"]') as HTMLElement;
        return {
          listStyle: getComputedStyle(li.parentElement!).listStyleType,
          listIndent: parseFloat(getComputedStyle(li.parentElement!).paddingInlineStart),
          // ⚠ 取 margin-block-**end**：首个子元素的 margin-block-start 被有意归零
          //   （容器自己有内边距，再叠一段外边距会显得上下不对称）
          pMargin: parseFloat(getComputedStyle(p).marginBlockEnd),
          h2Size: parseFloat(getComputedStyle(h2).fontSize),
          h2Weight: getComputedStyle(h2).fontWeight,
          pSize: parseFloat(getComputedStyle(p).fontSize),
          // `<table border="1">` 是「presentational hint」，权重低于任何作者样式：
          // preflight 的 `* { border: 0 solid }` 会把框线整片清掉
          tdBorder: parseFloat(getComputedStyle(td).borderTopWidth),
          // 反面：`border="0"` 的版式表格**不许**长出框线（2026-11-05 用户报的「一堆框框」）
          layoutBorder: parseFloat(getComputedStyle(layoutCell).borderTopWidth),
          // 2026-11-06：`td{float:left}` 不清掉的话 table-cell 被 blockify，列宽分配崩坏
          floatCellFloat: getComputedStyle(body.querySelector('[data-probe="float-cell"]')!).float,
          mainColWidth: body.querySelector('[data-probe="main-cell"]')!.getBoundingClientRect().width,
          decoColWidth: body.querySelector('[data-probe="float-cell"]')!.getBoundingClientRect().width,
        };
      });
      expect(shape.listStyle, "列表符号不能被 preflight 清成 none").not.toBe("none");
      expect(shape.listIndent, "列表要有缩进").toBeGreaterThan(0);
      expect(shape.pMargin, "段落之间要有间距").toBeGreaterThan(0);
      expect(shape.h2Size, "邮件里的标题要比正文大").toBeGreaterThan(shape.pSize);
      expect(Number(shape.h2Weight), "标题要加粗").toBeGreaterThanOrEqual(600);
      expect(shape.tdBorder, "border=1 的数据表要有框线").toBeGreaterThan(0);
      expect(shape.layoutBorder, 'border="0" 的版式表格不该长出框线').toBe(0);
      // 2026-11-06「有些场景显示效果还是不好」：阿里云通知信正文列被 `td{float:left}`
      // 压成 244/524，文字挤成一条竖线。浮动的单元格必须先被清掉，列宽才回得去。
      expect(shape.floatCellFloat, "td 上的 float 必须被清掉（否则 table-cell 会被 blockify）").toBe("none");
      expect(
        shape.mainColWidth,
        "float 清掉后 720 宽的正文列必须明显宽于 40 宽的装饰列",
      ).toBeGreaterThan(shape.decoColWidth * 3);
    });

    /**
     * 深色主题下的正文可读性（2026-11-05 用户报「很多邮件都根本看不见字」）。
     *
     * HTML 邮件是按**白纸**写的：发件人常写死深色文字（`color:#333` / `<font color>`）
     * 却不画背景，深色主题下就是「黑底黑字」；反过来，邮件自己画白底、文字沿用
     * 主题的近白前景色，又是「白底白字」。契约（实现见 `lib/mail/readable-colors.ts`）：
     *  · 只修**会被背景吃掉**的文字：透明底深色字 → 提亮；白底继承来的近白字 → 压暗；
     *  · 发件人自己画的深底浅字（本来就看得见）原样保留；
     *  · 切回浅色主题时内联覆盖逐条还原，不改写发件人原色；
     *  · 打印前还原（白纸浅字会消失），打印结束后（仍是深色）自动补回。
     */
    test("深色主题：正文「深色字 + 透明底」自动提亮，发件人的底色保持原样", async ({ page }) => {
      const calls = { flags: [] as unknown[], send: [], delete: [] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      await page.locator('[data-slot="mail-list"] > li').nth(0).locator("[data-mail-row]").click();
      await expect(page.locator(".mail-body")).toBeVisible();
      await expect(page.locator('.mail-body [data-probe="dark-text"]')).toBeVisible();

      /**
       * 量四处：探针（深色字 + 透明底）/ 白底块（继承主题前景色）/ 白底块里的链接 /
       * 深色块（发件人自画）。前景色与祖先背景链一律交给 canvas 解析（computed color
       * 可能是 oklch/lab），背景按 alpha 逐层合成——与「正文对比度达 WCAG AA」用例
       * 同一套算法。
       */
      const sample = () =>
        page.evaluate(() => {
          const canvas = document.createElement("canvas");
          canvas.width = canvas.height = 1;
          const ctx = canvas.getContext("2d")!;
          const parse = (value: string) => {
            ctx.clearRect(0, 0, 1, 1);
            ctx.fillStyle = "rgb(1 2 3)"; // 哨兵：非法颜色会保持它
            ctx.fillStyle = value;
            ctx.fillRect(0, 0, 1, 1);
            const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
            return [r, g, b, a / 255] as [number, number, number, number];
          };
          const over = (top: number[], bottom: number[]) => {
            const a = top[3] + bottom[3] * (1 - top[3]);
            return [0, 1, 2].map(
              (i) => (top[i] * top[3] + bottom[i] * bottom[3] * (1 - top[3])) / a,
            );
          };
          const lum = (c: number[]) => {
            const ch = (v: number) => {
              v /= 255;
              return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
            };
            return 0.2126 * ch(c[0]) + 0.7152 * ch(c[1]) + 0.0722 * ch(c[2]);
          };
          const probe = (el: Element) => {
            const layers: number[][] = [];
            let node: Element | null = el;
            while (node) {
              const c = parse(getComputedStyle(node).backgroundColor);
              if (c[3] > 0) {
                layers.push(c);
                if (c[3] >= 0.99) break;
              }
              node = node.parentElement;
            }
            let bg = [0, 0, 0, 1] as number[];
            for (let i = layers.length - 1; i >= 0; i--) bg = over(layers[i], bg);
            const fg = parse(getComputedStyle(el).color);
            const shown = fg[3] < 1 ? over(fg, bg) : fg;
            const [a, b] = [lum(shown), lum(bg)];
            return {
              contrast: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05),
              fgLum: a,
              bgLum: b,
              inline: (el as HTMLElement).style.getPropertyValue("color"),
            };
          };
          const body = document.querySelector(".mail-body")!;
          return {
            probe: probe(body.querySelector('[data-probe="dark-text"]')!),
            card: probe(body.querySelector('[data-probe="light-card"]')!),
            link: probe(body.querySelector('[data-probe="light-link"]')!),
            band: probe(body.querySelector('[data-probe="dark-band"]')!),
            // 老式模板的两条路径：`<font color>` 与 `bgcolor` 属性——
            // 它们不是内联 style，必须经 computed style 才看得见（真实邮件里极常见）
            font: probe(body.querySelector('[data-probe="font-tag"]')!),
            cell: probe(body.querySelector('[data-probe="bgcolor-cell"]')!),
          };
        });

      // 浅色主题（默认跟随系统 = 浅色）：发件人的深色文字本来就看得见，不做任何改写
      const light = await sample();
      expect(light.probe.fgLum, "浅色主题下发件人的 #333 应保持深色").toBeLessThan(0.4);
      expect(light.probe.inline, "浅色主题下不应有归一产生的内联覆盖").toBe("rgb(51, 51, 51)");
      expect(light.font.inline, "浅色主题下 <font color> 不该被写入内联覆盖").toBe("");
      expect(light.font.fgLum, "浅色主题下 <font color> 保持原色").toBeLessThan(0.4);
      expect(light.cell.bgLum, "bgcolor 白底在浅色主题下照旧").toBeGreaterThan(0.9);

      // 切到深色（走真实主题开关，与用户路径一致）
      await page.getByRole("button", { name: "切换主题" }).click();
      await page.getByRole("menuitem", { name: "深色" }).click();
      await expect
        .poll(() => page.evaluate(() => document.documentElement.classList.contains("dark")))
        .toBe(true);
      await expect.poll(async () => (await sample()).probe.contrast).toBeGreaterThanOrEqual(4.5);

      const dark = await sample();
      expect(dark.probe.inline, "深色主题下的提亮必须落到内联样式").not.toBe("rgb(51, 51, 51)");
      expect(dark.probe.contrast, "提亮后必须达到 WCAG AA").toBeGreaterThanOrEqual(4.5);
      expect(dark.card.bgLum, "白底块自己的底色不能被改").toBeGreaterThan(0.9);
      expect(dark.card.fgLum, "白底块里继承来的近白文字必须被压暗").toBeLessThan(0.35);
      // 链接颜色来自本站的 `a { color: var(--primary) }`（深色主题下近白），压在邮件
      // 自己的白底块上同样是白底白字——必须一起压暗
      expect(dark.link.contrast, "白底块里的链接也必须可读").toBeGreaterThanOrEqual(4.5);
      expect(dark.card.contrast, "白底块里的文字同样要达标").toBeGreaterThanOrEqual(4.5);
      expect(dark.band.fgLum, "发件人画的深底浅字保持原样").toBeGreaterThan(0.9);
      expect(dark.band.contrast, "深底浅字本来就是可读的").toBeGreaterThanOrEqual(4.5);
      // 老式模板：`<font color="#333">` 与 `<td bgcolor="#fff">` 都不是内联 style，
      // 归一必须按 computed style 读，否则真实邮件里这两类会漏掉
      expect(dark.font.inline, "<font color> 的提亮必须落到内联样式").not.toBe("");
      expect(dark.font.contrast, "<font color> 深色字同样要提亮到达标").toBeGreaterThanOrEqual(4.5);
      expect(dark.cell.bgLum, "bgcolor 白底不能被改").toBeGreaterThan(0.9);
      expect(dark.cell.contrast, "bgcolor 白底上继承来的文字同样要达标").toBeGreaterThanOrEqual(4.5);

      // 打印：深色提亮必须撤回（白纸浅字会消失）；打印结束后（仍是深色）再补回来
      await page.evaluate(() => {
        (window as unknown as { __printSnap?: unknown }).__printSnap = undefined;
        window.print = () => {
          const el = document.querySelector<HTMLElement>('[data-probe="dark-text"]');
          (window as unknown as { __printSnap?: unknown }).__printSnap = {
            dark: document.documentElement.classList.contains("dark"),
            color: el ? getComputedStyle(el).color : null,
          };
        };
      });
      await page.getByRole("button", { name: "更多" }).click();
      await page.getByRole("menuitem", { name: "打印" }).click();
      const printSnap = await page.evaluate(
        () =>
          (
            window as unknown as {
              __printSnap?: { dark: boolean; color: string | null };
            }
          ).__printSnap,
      );
      expect(printSnap?.dark, "打印快照必须已摘掉 dark 标记类").toBe(false);
      const printLum = await page.evaluate((color) => {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 1;
        const ctx = canvas.getContext("2d")!;
        ctx.fillStyle = color!;
        ctx.fillRect(0, 0, 1, 1);
        const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
        return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
      }, printSnap?.color);
      expect(printLum, "打印时正文必须还原成发件人的深色字（白纸浅字会消失）").toBeLessThan(0.35);
      // window.print 被桩掉后浏览器不会派发 afterprint；手动补一次，验证「打印后补回」
      await page.evaluate(() => window.dispatchEvent(new Event("afterprint")));
      await expect.poll(async () => (await sample()).probe.contrast).toBeGreaterThanOrEqual(4.5);

      // 切回浅色：内联覆盖还原成发件人原色（#333），不把浅色主题也改坏
      await page.getByRole("button", { name: "切换主题" }).click();
      await page.getByRole("menuitem", { name: "浅色" }).click();
      await expect
        .poll(() => page.evaluate(() => document.documentElement.classList.contains("dark")))
        .toBe(false);
      await expect.poll(async () => (await sample()).probe.inline).toBe("rgb(51, 51, 51)");
      expect((await sample()).probe.fgLum, "浅色主题下探针恢复发件人原色").toBeLessThan(0.4);
    });

    /**
     * 固定宽度邮件与「被拦截的大图」占位（2026-11-05 生产实测）。
     *
     * 营销邮件普遍按 736px 写死 `table width` / `img width`，而详情栏正文只有
     * 548~610px——
     *  · 不处理：整封信横向滚动（生产实测 Apple 836px、华为 958px），右侧内容要拖着看；
     *  · `img width="736"` 被剥成 1×1 占位图后仍按**属性宽度**铺开：734×734 的空虚线框，
     *    整封信被撑长一倍（Apple 那封 2721px → 封顶后 1395px），正文被推到很下面。
     * 契约：绝对宽度的表格按容器折行（**不做整体缩放**，字号不能变小）、占位图封顶 6rem，
     * 正文不再横向溢出；`width="100%"` 这类相对宽度必须保持原样（否则整块背景会缩水）。
     */
    test("正文：固定宽度邮件不横向溢出；被拦截的大图占位不撑成巨框", async ({ page }) => {
      const calls = { flags: [] as unknown[], send: [], delete: [] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      await page.locator('[data-slot="mail-list"] > li').nth(0).locator("[data-mail-row]").click();
      await expect(page.locator(".mail-body")).toBeVisible();
      // 2026-11-06「有些场景显示效果还是不好」：除了 table[width]，邮件还会用**内联样式**
      // 写死块级容器的像素宽（MacKed 验证码信 `min-width:820px` → 正文横向滚出 852px）。
      // 动态插入，不放进 MAIL_DETAIL_HTML（避免影响其它用例的正文高度）。
      await page.evaluate(() => {
        const box = document.createElement("div");
        box.setAttribute("data-probe", "fixed-card");
        box.setAttribute("style", "background:#ecf1f3;padding-top:20px;min-width:820px");
        box.textContent = "fixed width card";
        document.querySelector(".mail-body")!.append(box);
      });
      await expect(page.locator('.mail-body [data-probe="fixed-card"]')).toBeVisible();

      const shape = await page.evaluate(() => {
        const body = document.querySelector<HTMLElement>(".mail-body")!;
        const rect = (el: Element) => el.getBoundingClientRect();
        const wide = body.querySelector<HTMLElement>('[data-probe="wide-table"]')!;
        const pct = body.querySelector<HTMLElement>('[data-probe="pct-table"]')!;
        const img = body.querySelector<HTMLImageElement>('[data-probe="wide-img"]')!;
        const card = body.querySelector<HTMLElement>('[data-probe="fixed-card"]')!;
        return {
          bodyW: body.clientWidth,
          overflowX: body.scrollWidth - body.clientWidth,
          wideW: rect(wide).width,
          pctW: rect(pct).width,
          imgW: rect(img).width,
          imgH: rect(img).height,
          imgAttrW: img.getAttribute("width"),
          imgMaxW: getComputedStyle(img).maxWidth,
          cardW: rect(card).width,
        };
      });
      expect(shape.imgAttrW, "发件人的 width 属性要保留（只改渲染，不改 DOM 语义）").toBe("736");
      expect(shape.imgW, "占位图必须封顶（734px 的空框会把整封信撑长一倍）").toBeLessThanOrEqual(96);
      expect(shape.imgH, "占位图高度同样封顶").toBeLessThanOrEqual(96);
      expect(shape.imgW, "封顶后仍要有可见的虚线框").toBeGreaterThan(0);
      expect(shape.wideW, "固定宽度表格要按容器折行").toBeLessThanOrEqual(shape.bodyW);
      expect(shape.pctW, "width=100% 的相对宽度表格要保持相对宽度").toBeGreaterThan(shape.bodyW * 0.8);
      expect(shape.cardW, "写死 min-width 的块级容器也要跟随容器宽度").toBeLessThanOrEqual(shape.bodyW);
      expect(shape.overflowX, "正文不能横向滚动").toBeLessThanOrEqual(1);
    });

    /**
     * 深色主题下打印（2026-10-08 用户报「打印渲染还有很多问题」）：
     * 浏览器默认不打印背景 → 深色下就是**白纸白字**；勾上「背景图形」则是一整页黑底。
     * 契约：打印一律走浅色（正文近黑、纸面近白）。判据用亮度阈值而非具体色值。
     */
    test("打印：深色主题下导出仍是浅色（不印黑底 / 白字）", async ({ page }) => {
      const calls = { flags: [] as unknown[], send: [], delete: [] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      await page.locator('[data-slot="mail-list"] > li').nth(0).locator("[data-mail-row]").click();
      await expect(page).toHaveURL(/\/mail\/message\//);
      // 深色主题（next-themes 把 dark 挂在 html 上）+ 打印媒体
      await page.evaluate(() => document.documentElement.classList.add("dark"));
      await page.emulateMedia({ media: "print" });
      const lum = await page.evaluate(() => {
        // ⚠ 不能直接解析 computed color：Chrome 现在给的是 `lab(100 0 0)` / `oklch(...)`，
        //   而 canvas 会把任何 CSS 颜色解析成 sRGB 像素——借它拿到真实亮度
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 1;
        const ctx = canvas.getContext("2d")!;
        const lumOf = (color: string) => {
          ctx.fillStyle = color;
          ctx.fillRect(0, 0, 1, 1);
          const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
          return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
        };
        const body = getComputedStyle(document.body);
        const text = getComputedStyle(
          document.querySelector(".mail-body")?.firstElementChild ?? document.body,
        );
        return { bg: lumOf(body.backgroundColor), fg: lumOf(text.color), fgBody: lumOf(body.color) };
      });
      expect(lum.bg, "打印时页面底色必须是浅色").toBeGreaterThan(0.85);
      expect(Math.min(lum.fg, lum.fgBody), "打印时文字必须是深色").toBeLessThan(0.25);
      await page.emulateMedia({ media: "screen" });
      await page.evaluate(() => document.documentElement.classList.remove("dark"));
    });

    test("详情加载失败：友好文案（不回显 webmaild_unreachable 这类内部错误码）", async ({ page }) => {
      const calls: { flags: unknown[]; send: unknown[]; delete: unknown[]; detailError?: number } = {
        flags: [],
        send: [],
        delete: [],
        detailError: 502,
      };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      await page.locator('[data-slot="mail-list"] > li').nth(0).locator("[data-mail-row]").click();
      const detail = page.locator('[data-slot="mail-pane-detail"]');
      await expect(detail).toContainText("邮件服务暂时不可用");
      await expect(detail).not.toContainText("webmaild_unreachable");
      // 详情是**独立请求**：列表那侧的重试管不到它，所以详情自己必须有出口
      // （2026-10-10 第十二轮：改版前这里只有一行红字，没有任何动作）
      const retry = detail.getByRole("button", { name: "重试" });
      await expect(retry).toBeVisible();

      // 点重试时后台恢复 → 原地把这封邮件渲染出来（不是回列表重点一次）
      calls.detailError = undefined;
      await retry.click();
      await expect(detail).toContainText("HTML Newsletter");
      await expect(detail).not.toContainText("邮件服务暂时不可用");
    });

    /**
     * 会话过期（2026-10-10 第十二轮）。
     *
     * 起因：列表错误态此前把文案硬编码成「邮件服务暂时不可用，请稍后重试」——**401 也被
     * 这么说**。用户面对的是「稍后重试」按钮，而真正要做的是重新登录，点一百次也不会好。
     * 契约：401 说「登录状态已失效，请重新登录」，动作给「重新登录」（不给「重试」）。
     */
    test("会话过期（401）：列表与底栏都说重新登录，不给「重试」", async ({ page }) => {
      const calls: { flags: unknown[]; send: unknown[]; delete: unknown[]; listError?: number } = {
        flags: [],
        send: [],
        delete: [],
        listError: 401,
      };
      // 健康端点先按正常返回，后面再翻成 401（同一个对象按请求实时读取）
      const health: {
        webmail?: { status: number; body: unknown };
        mailagentd?: { status: number; body: unknown };
      } = {};
      await stubMailApi(page, calls, health);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      // ① 列表接口 401（health 还活着）
      await gotoReady(page, "/mail");
      const list = page.locator('[data-slot="mail-pane-list"]');
      await expect(list).toContainText("登录状态已失效");
      await expect(list).not.toContainText("邮件服务暂时不可用");
      await expect(list.getByRole("link", { name: "重新登录" })).toBeVisible();
      await expect(list.getByRole("button", { name: "重试" })).toHaveCount(0);
      // 底栏同口径：不能一边说「会话过期」一边说「邮件服务不可达」（2026-10-10 前是后者）
      await expect(page.locator('[data-slot="mail-sync-alert-text"]')).toContainText(
        "登录状态已失效",
      );

      // ② 连健康端点也 401（会话真的没了，列表本身读得出来）——底栏同样得说重新登录
      calls.listError = undefined;
      health.webmail = { status: 401, body: { error: "unauthorized" } };
      health.mailagentd = { status: 401, body: { error: "unauthorized" } };
      await gotoReady(page, "/mail");
      await expect(page.locator('[data-slot="mail-list"] > li').first()).toBeVisible();
      await expect(page.locator('[data-slot="mail-sync-alert-text"]')).toContainText(
        "登录状态已失效",
      );
    });

    /**
     * 中途挂掉（2026-10-10 第十二轮）：列表已经加载出来了，点「刷新」时后台挂了。
     * 契约：**已经读到的邮件一封都不能少**（旧行为是把整块列表换成错误空态，用户正在看的
     * 东西连同滚动位置一起消失），失败只体现为头顶一行可重试的说明。
     */
    test("刷新失败（列表已在屏）：旧邮件保留，只加一行说明", async ({ page }) => {
      const calls: { flags: unknown[]; send: unknown[]; delete: unknown[]; listError?: number } = {
        flags: [],
        send: [],
        delete: [],
      };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      const rows = page.locator('[data-slot="mail-list"] > li');
      // ⚠ 必须显式等列表出现再数：`gotoReady` 只保证水合完成，不等首屏数据
      //   （生产构建更快、读得太早会数到 0 行——2026-10-10 全量跑时正是这么红的）
      await expect(rows.first()).toBeVisible();
      const before = await rows.count();
      expect(before).toBeGreaterThan(3);

      calls.listError = 502; // 后台此刻挂了
      await page.getByRole("button", { name: "刷新" }).click();

      const stale = page.locator('[data-slot="mail-list-stale"]');
      await expect(stale).toContainText("未能刷新");
      await expect(rows).toHaveCount(before);
      // 旧列表还在，就不该把底栏也说成「列表读取失败」（那是「什么都没有」的说法）
      await expect(page.locator('[data-slot="mail-sync-alert-text"]')).toHaveCount(0);
    });

    /**
     * 半死状态（2026-10-10 第十二轮）：`/health` 说同步一切正常，但列表接口读不出来。
     * 契约：底栏不能在这时说「上次收到新邮件 x 前」——左栏「加载失败」与底栏一片绿
     * 是自相矛盾的（边界取证时就是这么显示的）。
     */
    test("列表读不出来时，底栏不再显示「正常」", async ({ page }) => {
      const calls = { flags: [] as unknown[], send: [], delete: [] as unknown[], listError: 502 };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      await expect(page.locator('[data-slot="mail-pane-list"]')).toContainText("加载失败");
      await expect(page.locator('[data-slot="mail-sync-alert-text"]')).toContainText(
        "邮件列表读取失败",
      );
      // 「正常态文案」与它的绿点一起让位
      await expect(page.locator('[data-slot="mail-sync-latest"]')).toHaveCount(0);
      await expect(page.locator('[data-slot="mail-sync-dot"]')).toHaveCount(0);
    });

    /**
     * 取证能力（2026-10-07）：普通账号此前既看不到原始邮件头，也下载不到 .eml——
     * 只有 agent 只读页有。超大邮件（truncated）更是点开一片空白且无任何提示。
     */
    test("原始邮件：头部按原文展示 + .eml 下载；超大邮件给出下载入口", async ({ page }) => {
      const calls = {
        flags: [] as unknown[],
        send: [],
        delete: [] as unknown[],
        source: [] as unknown[],
        // w02（列表第 3 行「Weekly Digest」）按「只入库索引」返回：走界面自己的导航
        truncatedIds: ["mid:w02@test.local"] as string[],
      };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      // 普通邮件：原始邮件对话框（头部顺序与原文一致）+ .eml 下载链接
      await gotoReady(page, "/mail");
      await page.locator('[data-slot="mail-list"] > li').nth(0).locator("[data-mail-row]").click();
      await expect(page).toHaveURL(/\/mail\/message\//);
      // 入口在主题行右侧的「更多」菜单里（操作栏只放对信的动作）
      await page.getByRole("button", { name: "更多" }).click();
      await page.getByRole("menuitem", { name: "原始邮件" }).click();
      const rawDialog = page.locator('[data-slot="dialog-content"]');
      const headers = rawDialog.locator('[data-slot="mail-raw-headers"]');
      await expect(headers).toContainText("From: newsletter@example.com");
      await expect(headers).toContainText("Message-ID: <w03@test.local>");
      // 顺序 = 原文顺序（From 在 Subject 之前）
      const text = (await headers.textContent()) ?? "";
      expect(text.indexOf("From:")).toBeLessThan(text.indexOf("Subject:"));
      const eml = rawDialog.getByRole("link", { name: "下载 .eml 原件" });
      await expect(eml).toHaveAttribute("href", /\/api\/mail\/message\/.+\/source$/);
      // 没有「先下载完整邮件」的说明（这封有原文）
      await expect(rawDialog.getByText(/先点正文上方/)).toHaveCount(0);
      await page.keyboard.press("Escape");

      // 超大邮件：正文区给出说明 + 「下载完整邮件」按钮，点了才发 POST /source
      await page.locator('[data-slot="mail-list"] > li').nth(2).locator("[data-mail-row]").click();
      const notice = page.locator('[data-slot="mail-truncated-notice"]');
      await expect(notice).toBeVisible();
      await expect(notice).toContainText("正文与附件还没下载");
      // 文案不再写死阈值与「省流量/磁盘」之类内部理由（2026-10-14 重写）
      await expect(notice).toContainText("通常只要几秒");
      await notice.getByRole("button", { name: "下载完整邮件" }).click();
      await expect.poll(() => calls.source?.length ?? 0).toBe(1);
      expect(String(calls.source?.[0])).toContain("/message/");
      await expect(page.getByText("已下载完整邮件")).toBeVisible();
    });

    /**
     * 精简原文（附件门控，2026-10-08）：**正文照常可读**，附件没随同步下载——
     * 界面上**没有任何**「未下载」痕迹（2026-10-14 用户第三轮反馈），附件就是普通的
     * 可点开条目，点它由服务端按需取那一个部件。
     *
     * 与「超大邮件只存索引」的区别就在这里：那种情况正文也是空的（上一块提示管那个）。
     */
    test("精简原文：正文可读、附件照常列出可点（不是空邮件）", async ({ page }) => {
      const calls = { flags: [], send: [], delete: [], partialIds: ["mid:w02@test.local"] as string[] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);
      await gotoReady(page, "/mail");

      await page.locator('[data-slot="mail-list"] > li').nth(2).locator("[data-mail-row]").click();
      // 正文可读（这正是这个功能的要点）
      await expect(page.getByText("本周要闻：正文照常可读。")).toBeVisible();
      // 不是那块「正文与附件都没下载」的空态告警；也**没有**任何「未下载」痕迹——
      // 全局提示条（第二轮）与附件行标记（第三轮）都已删除：内部状态不进 UI
      await expect(page.locator('[data-slot="mail-truncated-notice"]')).toHaveCount(0);
      await expect(page.locator('[data-slot="mail-partial-notice"]')).toHaveCount(0);

      // 附件照常列出，就是一条普通的可点条目（无标记、无「取回」类悬浮说明）
      const items = page.locator('[data-slot="mail-pane-detail"] a[download]');
      await expect(items).toHaveCount(1);
      await expect(items.first()).toContainText("report.pdf");
      await expect(items.first().locator('[data-slot="attachment-deferred"]')).toHaveCount(0);
      await expect(items.first()).not.toHaveAttribute("title");
      await expect(items.first()).toHaveAttribute(
        "href",
        /\/api\/mail\/message\/.+\/attachment\/1$/,
      );

      // 「原始邮件」对话框（2026-10-14）：partial 给说明而不是 .eml 下载链接
      await page.getByRole("button", { name: "更多" }).click();
      await page.getByRole("menuitem", { name: "原始邮件" }).click();
      const rawDialog = page.locator('[data-slot="dialog-content"]');
      await expect(rawDialog.getByText("附件还没有下载，暂时不能下载 .eml 原件。")).toBeVisible();
      await expect(rawDialog.getByRole("link", { name: "下载 .eml 原件" })).toHaveCount(0);
    });

    test("通讯录：空态 → 新增 → 编辑 → 自动收录一键存入 → 删除", async ({ page }) => {
      // 两处 `waitForToastsToClear` 各最多等一个 toast 寿命（5s），慢机器上留足余量
      test.setTimeout(60_000);
      const calls = { flags: [], send: [], delete: [], contacts: [] as unknown[] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail/contacts");
      // 页头（4.13）：左上角「返回邮箱」（曾放右上角且叫「返回收件箱」，与 /mail 的 h1「邮箱」对不上——用户 2026-10 反馈）
      const back = page.getByRole("link", { name: "返回邮箱" });
      await expect(back).toBeVisible();
      const mainBox = (await page.locator("main").boundingBox())!;
      const backBox = (await back.boundingBox())!;
      const h1Box = (await page.getByRole("heading", { name: "通讯录", level: 1 }).boundingBox())!;
      expect(backBox.x, "返回入口必须在左半边，不能在右上角").toBeLessThan(mainBox.x + mainBox.width / 2);
      expect(backBox.y, "返回入口在标题上方").toBeLessThan(h1Box.y);

      // 空态有可见文案（stub 预置的「自己地址」联系人被过滤 → 可见联系人 = 0）；自动收录区有两条
      await expect(page.getByText("还没有联系人")).toBeVisible();
      await expect(page.locator('[data-slot="contact-list"]')).toHaveCount(0);

      // 我的账号（4.10）：webmail 账号（2 个）+ agent 信箱（1 个），且只读（没有编辑/删除）
      const ownRows = page.locator('[data-slot="own-address-list"] > li');
      await expect(ownRows).toHaveCount(3);
      await expect(ownRows.nth(0)).toContainText("me@mail.example.cn");
      await expect(ownRows.nth(2)).toContainText("agent@mail.example.cn");
      await expect(ownRows.nth(2)).toContainText("agent 信箱");
      await expect(page.locator('[data-slot="own-address-list"]').getByRole("button")).toHaveCount(0);
      // 「账号重复」锁定：agent@mail.example.cn 只在「我的账号」出现一次，联系人区没有第二份
      await expect(page.getByText("agent@mail.example.cn")).toHaveCount(1);
      const known = page.locator('[data-slot="known-sender-list"] > li');
      await expect(known).toHaveCount(2);

      // 拦截：把自己的地址存进通讯录会被拒绝（不发请求）
      await page.getByRole("button", { name: "新增联系人" }).click();
      const blockDialog = page.locator('[data-slot="dialog-content"]');
      await blockDialog.getByLabel("姓名").fill("自己");
      await blockDialog.getByLabel("邮箱").fill("agent@mail.example.cn");
      await blockDialog.getByRole("button", { name: "保存" }).click();
      await expect(page.getByText("已在「我的账号」中")).toBeVisible();
      expect(calls.contacts).toHaveLength(0);
      await page.keyboard.press("Escape");

      // 新增
      await page.getByRole("button", { name: "新增联系人" }).click();
      const dialog = page.locator('[data-slot="dialog-content"]');
      await dialog.getByLabel("姓名").fill("张老师");
      await dialog.getByLabel("邮箱").fill("zhang@example.com");
      await dialog.getByLabel("备注").fill("校友");
      await dialog.getByRole("button", { name: "保存" }).click();
      await expect.poll(() => calls.contacts.length).toBe(1);
      expect(calls.contacts[0]).toEqual({
        method: "POST",
        body: { name: "张老师", email: "zhang@example.com", note: "校友" },
      });
      const rows = page.locator('[data-slot="contact-list"] > li');
      await expect(rows).toHaveCount(1);
      await expect(rows.nth(0)).toContainText("张老师");
      await expect(rows.nth(0)).toContainText("zhang@example.com");
      await expect(rows.nth(0)).toContainText("校友");
      // 保存后自动收录区的同地址消失
      await expect(known).toHaveCount(1);

      // 编辑：改名
      await rows.nth(0).hover();
      await rows.nth(0).getByRole("button", { name: "编辑" }).click();
      await dialog.getByLabel("姓名").fill("张老師（改名）");
      await dialog.getByRole("button", { name: "保存" }).click();
      await expect.poll(() => calls.contacts.length).toBe(2);
      expect(calls.contacts[1]).toMatchObject({ method: "PATCH", id: "c1" });
      await expect(rows.nth(0)).toContainText("张老師（改名）");

      // 自动收录一键存入：bob@example.com 存入后收录区清空
      // ⚠ 前面三步各留了一条 toast，叠在右下角正好盖住这个按钮（见 waitForToastsToClear）
      await waitForToastsToClear(page);
      await known.nth(0).getByRole("button", { name: "存入通讯录" }).click();
      await expect.poll(() => calls.contacts.length).toBe(3);
      expect(calls.contacts[2]).toMatchObject({ method: "POST", body: { email: "bob@example.com" } });
      await expect(page.locator('[data-slot="known-sender-list"]')).toHaveCount(0);
      await expect(rows).toHaveCount(2);

      // 删除：确认弹窗 → 确认后才删
      await waitForToastsToClear(page);
      await rows.nth(0).hover();
      await rows.nth(0).getByRole("button", { name: "删除" }).click();
      const confirm = page.locator('[data-slot="confirm-dialog"]');
      await expect(confirm).toBeVisible();
      await confirm.getByRole("button", { name: "删除" }).click();
      await expect.poll(() => calls.contacts.length).toBe(4);
      expect(calls.contacts[3]).toMatchObject({ method: "DELETE", id: "c1" });
      await expect(rows).toHaveCount(1);
    });

    /**
     * 读「同一个账号在两处显示的色点颜色」：底栏账号一览 vs 账号管理弹窗列表。
     *
     * ⚠ 断言方式是**两处互相比对**，不是比对具体色值（`rgb(30,175,213)` 这类）——色板值由
     *   `scripts/gen-account-colors.mjs` 算出、会随「柔和度」调整，锁死值只会换来假红。
     *   「同一个账号在两处必须是同一个色」才是契约（2026-10-09 用户报「账号管理页显示的账号颜色
     *   和底栏指示器有色差」：弹窗当年把色板名当 CSS 颜色内联，`pink` 被画成 #FFC0CB）。
     * ⚠ 2026-10-10 起账号管理弹窗**没有颜色选择器**了（颜色全自动分配），故这里只比对两处色点。
     */
    const colorProbe = (page: Page) =>
      page.evaluate(() => {
        // ⚠ 计算样式可能是 lab()/oklch()，canvas 的 fillStyle **不会**归一成 rgb（只原样回显）→
        //   必须真画一个像素再 getImageData 读回
        const hex = (css: string) => {
          const ctx = document.createElement("canvas").getContext("2d")!;
          ctx.fillStyle = "#000000";
          ctx.fillStyle = css;
          ctx.fillRect(0, 0, 1, 1);
          const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
          return "#" + [r, g, b].map((n) => n.toString(16).padStart(2, "0")).join("");
        };
        // 条目里的 aria-hidden 有两个（色点 + 「·」分隔符）——取无文本的那个
        const dotOf = (row: Element) =>
          [...row.querySelectorAll("[aria-hidden]")].find((d) => !d.textContent) ?? null;
        const bar: Record<string, string> = {};
        document.querySelectorAll('[data-slot="mail-statusbar-accounts"] > span').forEach((el) => {
          const name = (el.textContent ?? "").replace(/^·/, "").trim();
          const dot = dotOf(el);
          if (name && dot) bar[name] = hex(getComputedStyle(dot).backgroundColor);
        });
        const dialog: Record<string, string> = {};
        document.querySelectorAll('[data-slot="account-list"] > li').forEach((li) => {
          const name = li.querySelector("p")?.textContent?.trim() ?? "";
          const dot = li.querySelector('span[aria-hidden]');
          if (name && dot) dialog[name] = hex(getComputedStyle(dot).backgroundColor);
        });
        return { bar, dialog };
      });

    test("账号管理：列出账号 → 新增（连接测试后落盘）→ 删除（确认弹窗）", async ({ page }) => {
      const calls = { flags: [], send: [], delete: [], accounts: [] as unknown[] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      // 入口在页面头部（与通讯录、agent 入口并列）
      await page.getByRole("button", { name: "账号", exact: true }).click();
      const dialog = page.locator('[data-slot="dialog-content"]');
      await expect(dialog.getByText("账号管理")).toBeVisible();

      // 已添加账号列表：两条桩数据
      const rows = dialog.locator('[data-slot="account-list"] > li');
      await expect(rows).toHaveCount(2);
      await expect(rows.nth(0)).toContainText("主账号");
      await expect(rows.nth(0)).toContainText("me@mail.example.cn");
      // 远程图片白名单不在这个弹窗里（2026-10-14 起它在独立的设置页 /mail/settings，见 4.4）：
      // 它是全站设置，放在账号表单下方会被读成「随保存一起提交」的东西
      await expect(dialog.locator('[data-slot="remote-image-whitelist"]')).toHaveCount(0);

      // 色点一致性（2026-10-09 用户报「账号管理页显示的账号颜色和底栏指示器有色差」）：
      // 同一个账号在弹窗列表与底栏必须逐字节同色。弹窗曾把色板名（cyan/pink/…）当 CSS 颜色
      // 内联 —— 它们恰好都是 CSS 具名颜色，`pink` 画出来是 #FFC0CB，而底栏走的是一套算出来的
      // 柔和色：**不报错，只是静默画出另一个色**（实测 ΔE 50）。
      const light = await colorProbe(page);
      expect(Object.keys(light.bar).length, "底栏应列出全部账号（宽度 ≥40rem）").toBe(2);
      for (const name of ["主账号", "学校"]) {
        expect(light.dialog[name], `「${name}」在弹窗与底栏必须同色`).toBe(light.bar[name]);
      }

      // 新增：展开表单 → 填写 → 提交（未填密码时后端 400 的分支不在此覆盖，由 webmail 单测锁定）
      await dialog.getByRole("button", { name: "添加账号" }).click();
      // 表单打开 = 这一屏只属于正在编辑的那个账号：账号列表整块收起
      // （2026-10-14 用户反馈：列表贴着表单字段，会被读成这个账号的资料的一部分）
      await expect(dialog.locator('[data-slot="account-list"]')).toHaveCount(0);
      // 账号颜色（2026-10-10）：表单里**没有**颜色选择器，颜色完全由后端在落盘时分配
      // （旧实现有五个色钮 + 一段「系统会自动挑、你也能改」的解释文案，用户反馈多余）
      await expect(dialog.locator('[data-slot="account-color-picker"]')).toHaveCount(0);
      await dialog.getByLabel("备注名").fill("镜像");
      await dialog.getByLabel("邮箱地址").fill("mirror@example.com");
      await dialog.getByLabel("密码 / 授权码").fill("secret");
      await dialog.getByLabel("主机").first().fill("imap.example.com");
      await dialog.getByLabel("主机").nth(1).fill("smtp.example.com");
      await dialog.getByRole("button", { name: "测试并保存" }).click();
      await expect.poll(() => calls.accounts?.length).toBe(1);
      expect(calls.accounts?.[0]).toMatchObject({
        method: "POST",
        body: { displayName: "镜像", email: "mirror@example.com" },
      });
      // 前端不下发 color：分配权在后端（`nextAccountColor()`，新建 = 第一个未被占用的色名）
      expect((calls.accounts?.[0] as { body: Record<string, unknown> }).body.color).toBeUndefined();
      // 保存后回到管理视图：列表连同新账号一起回来
      await expect(rows).toHaveCount(3);
      await expect(rows.nth(2)).toContainText("mirror@example.com");

      // 删除：确认弹窗 → 确认后才删（取消不删）
      await rows.nth(2).getByRole("button", { name: "删除账号 mirror@example.com" }).click();
      const confirm = page.locator('[data-slot="confirm-dialog"]');
      await expect(confirm).toBeVisible();
      await confirm.getByRole("button", { name: "取消" }).click();
      await expect(confirm).toHaveCount(0);
      await expect(rows).toHaveCount(3);

      await rows.nth(2).getByRole("button", { name: "删除账号 mirror@example.com" }).click();
      await page.locator('[data-slot="confirm-dialog"]').getByRole("button", { name: "确定" }).click();
      await expect.poll(() => calls.accounts?.length).toBe(2);
      expect(calls.accounts?.[1]).toMatchObject({ method: "DELETE", id: "mirror" });
      await expect(rows).toHaveCount(2);

      // 只剩一个账号时删除按钮禁用（后端 409「至少保留一个」的前置拦截，避免点了才报错）
      await rows.nth(1).getByRole("button", { name: "删除账号 ysy@edu.example.cn" }).click();
      // 确认弹窗要说明会清掉多少本地副本（2026-10-08：删除曾卡 41 秒且无任何说明）
      await expect(page.getByText("及其已同步的 6 封邮件副本")).toBeVisible();
      await page.locator('[data-slot="confirm-dialog"]').getByRole("button", { name: "确定" }).click();
      await expect(rows).toHaveCount(1);
      await expect(rows.nth(0).getByRole("button", { name: /^删除账号/ })).toBeDisabled();
    });

    /**
     * 同步文件夹选择器（4.15，2026-10-07）：此前是手打的逗号字符串——写错（Sent vs
     * 「已发送」）会静默少同步一个文件夹，最典型的症状是新账号「发件」页永远为空。
     * 现在：探测（POST /folders，用表单里现填的连接参数）→ 勾选 → 随账号一起提交。
     */
    /**
     * 同步范围（2026-10-10 按用户反馈重做）：以前这里是一长串**服务器文件夹路径**加两个
     * 没头没脑的按钮（「用推荐的一组 / 清空」），用户说「还是很混乱，且很丑」「看了也
     * 一头雾水」。现在按用户视角问「站内显示哪些邮件」：收件箱锁定常开、已发送 / 垃圾邮件
     * 各一个开关（说明里直接写清它决定哪个页面有没有内容）、其余文件夹收进折叠区。
     *
     * 契约：① 新增模式下「读取服务器文件夹」要先填密码才能点（探测 = 真登录一次）；
     * ② 探测请求带上表单里的连接参数；③ 后端给的推荐集被预选成开关（不是空面板）；
     * ④ 面板里只出现人话标签，服务器路径藏在「其他文件夹」折叠区里；
     * ⑤ 关掉「我发出的邮件」时给出后果提醒；⑥ 勾选结果随账号提交（收件箱恒定在列）。
     */
    test("账号管理：同步范围（读取服务器文件夹 → 推荐集预选 → 开关随账号提交）", async ({ page }) => {
      const calls = { flags: [], send: [], delete: [], accounts: [] as unknown[], folders: [] as unknown[] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      await page.getByRole("button", { name: "账号", exact: true }).click();
      const dialog = page.locator('[data-slot="dialog-content"]');
      await dialog.getByRole("button", { name: "添加账号" }).click();

      const sync = dialog.locator('[data-slot="folder-sync"]');
      const read = dialog.getByRole("button", { name: "读取服务器文件夹" });
      // 未填密码时不能读（新增模式拿不到已存凭据）——面板先把当前范围说清楚
      await expect(read).toBeDisabled();
      await expect(sync).toContainText("未指定");
      await expect(sync).toContainText("收件箱 + 已发送 + 垃圾邮件");
      await dialog.getByLabel("备注名").fill("镜像");
      await dialog.getByLabel("邮箱地址").fill("mirror@example.com");
      await dialog.getByLabel("密码 / 授权码").fill("secret");
      await dialog.getByLabel("主机").first().fill("imap.example.com");
      await dialog.getByLabel("主机").nth(1).fill("smtp.example.com");
      await expect(read).toBeEnabled();

      await read.click();
      await expect.poll(() => calls.folders?.length).toBe(1);
      expect(calls.folders?.[0]).toMatchObject({
        imapHost: "imap.example.com",
        email: "mirror@example.com",
        password: "secret",
      });

      // 人话标签 + 推荐集已预选（收件箱是锁定对勾，不是可点复选框 → 勾上的 input 只有 2 个）
      await expect(sync).toContainText("收件箱");
      await expect(sync).toContainText("我发出的邮件");
      await expect(sync).toContainText("垃圾邮件");
      await expect(sync.locator('input[type="checkbox"]:checked')).toHaveCount(2);
      // 服务器路径不进主面板，收在「其他文件夹」里且默认收起
      await expect(sync.getByText("项目")).toHaveCount(0);
      const more = sync.locator('[data-slot="folder-more-toggle"]');
      await expect(more).toContainText("其他文件夹（1 个）");
      await more.click();
      await expect(sync.getByText("项目")).toBeVisible();

      // 勾上自定义文件夹、关掉发件箱（关掉时会出现后果提醒）
      await sync.locator("label").filter({ hasText: "项目" }).locator("input").check();
      const sent = sync.locator("label").filter({ hasText: "我发出的邮件" }).locator("input");
      await sent.uncheck();
      await expect(sync).toContainText("关掉后，你从这个账号发出的邮件在站内看不到");

      await dialog.getByRole("button", { name: "测试并保存" }).click();
      await expect.poll(() => calls.accounts?.length).toBe(1);
      expect(calls.accounts?.[0]).toMatchObject({
        method: "POST",
        // 收件箱恒定在列（它在界面上是锁定常开的），关掉的那个不在列
        body: { folders: ["INBOX", "垃圾邮件", "项目"] },
      });
    });

    /**
     * 文件夹清单**按账号**探测（2026-10-10 用户报：「我添加了这个账号后没有手动修改过，
     * 现在『同步文件夹』中自动显示已有 INBOX / 已发送 / 垃圾邮件，但是下方未添加的里面
     * 又有 Sent Messages 和 Junk」）。
     *
     * 那不是这个账号的清单，而是**上一个被探测过的账号**的：`folderList` 是弹窗组件的
     * state、弹窗常驻挂载，而旧代码只在「清单为空」时探测 → 一个页面会话里**只有第一次
     * 打开选择器真探测过**，之后编辑任何账号看到的都是第一次那个账号的文件夹（实测复现：
     * 先看 QQ 账号，再编辑阿里云账号，面板里列的仍是 QQ 的 `Sent Messages / Drafts /
     * Deleted Messages / Junk / Archives / 其他文件夹/QQ邮件订阅`）。危害不止是看不懂：
     * 用户照着它勾选，会把**别的账号的文件夹路径**写进这个账号的白名单。
     *
     * 契约：① 每个账号各探测一次；② 面板里只有**当前账号**的文件夹（换账号就换清单，
     * 上一个账号的清单一条都不许留）；③ 面板属于「一次表单会话」，关掉表单后不该再弹开着；
     * ④ 表单打开时账号列表**收起**（2026-10-14 起，换账号要先「取消」回列表）。
     */
    test("账号管理：文件夹清单按账号探测，不串用上一个账号的清单", async ({ page }) => {
      const calls = {
        flags: [],
        send: [],
        delete: [],
        accounts: [] as unknown[],
        folders: [] as unknown[],
        folderQueries: [] as string[],
      };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      await page.getByRole("button", { name: "账号", exact: true }).click();
      const dialog = page.locator('[data-slot="dialog-content"]');
      const sync = dialog.locator('[data-slot="folder-sync"]');
      const more = sync.locator('[data-slot="folder-more-toggle"]');

      // acc1 的清单：INBOX / 已发送 / 垃圾邮件 / 项目（桩里 acc2 才有 Sent）——编辑即自动读
      await dialog.getByRole("button", { name: "编辑账号 me@mail.example.cn" }).click();
      // 表单打开 = 这一屏属于这一个账号：账号列表收起，切换账号得先「取消」
      await expect(dialog.locator('[data-slot="account-list"]')).toHaveCount(0);
      await expect(sync).toContainText("垃圾邮件");
      await expect(more).toContainText("其他文件夹（1 个）");
      await expect(sync.getByText("项目")).toHaveCount(0); // 折叠区默认收起
      await more.click();
      await expect(sync.getByText("项目")).toBeVisible();
      await expect(sync, "「Sent」是 acc2 的文件夹").not.toContainText("Sent");

      // ② 取消回列表、改编辑另一个账号：面板必须换成 acc2 的清单（旧实现复用 acc1 的）
      await dialog.getByRole("button", { name: "取消", exact: true }).click();
      await dialog.getByRole("button", { name: "编辑账号 ysy@edu.example.cn" }).click();
      await expect(sync).toContainText("我发出的邮件");
      await expect(sync, "acc2 没有垃圾文件夹，这一行不该在").not.toContainText("垃圾邮件");
      await expect(more, "acc2 只有收件箱 + 已发送，没有「其他文件夹」").toHaveCount(0);
      await expect(sync, "上一个账号的清单不能留在面板里").not.toContainText("项目");

      // ③ 关掉表单再回来：面板不能停在上一个账号的清单上
      await dialog.getByRole("button", { name: "取消", exact: true }).click();
      await dialog.getByRole("button", { name: "编辑账号 me@mail.example.cn" }).click();
      await expect(sync).toContainText("垃圾邮件");
      await expect(more).toContainText("其他文件夹（1 个）");

      expect(calls.folderQueries, "清单按账号记账：每次都是为自己这个账号探测").toEqual([
        "acc1",
        "acc2",
        "acc1",
      ]);
    });

    /**
     * 输入邮箱地址后自动填 IMAP / SMTP 主机（2026-10-08 用户要求）。
     * 契约：① 常见服务商给确定主机名；② 其余域名按 `imap.<域名>` / `smtp.<域名>` 约定猜；
     * ③ **用户手改过就不再覆盖**（"如果不对用户自己会改"）。
     */
    test("账号管理：输入邮箱后自动填主机；手改过的不再被覆盖", async ({ page }) => {
      const calls = { flags: [] as unknown[], send: [], delete: [] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      await page.getByRole("button", { name: "账号", exact: true }).click();
      const dialog = page.locator('[data-slot="dialog-content"]');
      await dialog.getByRole("button", { name: "添加账号" }).click();
      const imapHost = dialog.getByLabel("主机").first();
      const smtpHost = dialog.getByLabel("主机").nth(1);

      // 常见服务商：确定的两条主机名
      await dialog.getByLabel("邮箱地址").fill("someone@gmail.com");
      await expect(imapHost).toHaveValue("imap.gmail.com");
      await expect(smtpHost).toHaveValue("smtp.gmail.com");

      // 换域名 → 跟着变（仍是自动填的值，可以覆盖）
      await dialog.getByLabel("邮箱地址").fill("me@shaoyuanyu.cn");
      await expect(imapHost).toHaveValue("imap.shaoyuanyu.cn");
      await expect(smtpHost).toHaveValue("smtp.shaoyuanyu.cn");

      // 用户手改 IMAP 主机 → 再改邮箱域名时它不动，SMTP 仍随域名走
      await imapHost.fill("imap.qiye.aliyun.com");
      await dialog.getByLabel("邮箱地址").fill("me@example.org");
      await expect(imapHost, "手改过的主机不能被自动填覆盖").toHaveValue("imap.qiye.aliyun.com");
      await expect(smtpHost).toHaveValue("smtp.example.org");

      // 域名还没成形（没有 @ 后段）时不动表单
      await dialog.getByLabel("邮箱地址").fill("nobody");
      await expect(imapHost).toHaveValue("imap.qiye.aliyun.com");
      await expect(smtpHost).toHaveValue("smtp.example.org");
    });

    test("远程图片白名单：设置页（/mail/settings）列表呈现，增删即时生效，保存失败有提示（4.4）", async ({ page }) => {
      const calls = { flags: [], send: [], delete: [], whitelist: [] as unknown[] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      // 入口是一条**链接**（2026-10-14 用户要求：跳转到设置页面，不挤小弹窗）
      await gotoReady(page, "/mail");
      await page.getByRole("link", { name: "设置", exact: true }).click();
      await expect(page).toHaveURL(/\/mail\/settings$/);
      // 独立整页 + 共享页头（与通讯录 / agent 邮件同规格）
      await expect(page.getByRole("heading", { name: "设置", level: 1 })).toBeVisible();
      const wl = page.locator('[data-slot="remote-image-whitelist"]');
      await expect(wl).toBeVisible();
      // 白名单是**列表**（一行一个域名 + 行尾移除按钮），不再是排成一片的小胶囊；
      // 初始列表来自 GET /remote-image-domains
      await expect(wl).toContainText("edu.cn");
      await expect(wl.locator("li")).toHaveCount(1);

      // 新增：大小写归一化为小写，PUT 全量数组
      await wl.getByRole("textbox").fill("Springer.com");
      await wl.getByRole("button", { name: "添加", exact: true }).click();
      await expect.poll(() => calls.whitelist.length).toBe(1);
      expect(calls.whitelist[0]).toMatchObject({ domains: ["edu.cn", "springer.com"] });
      await expect(wl).toContainText("springer.com");
      await expect(wl.locator("li")).toHaveCount(2);

      // 移除：PUT 剩下的数组，那一行消失（行尾「移除」按钮常显，次要色）
      await wl.locator("li").first().hover();
      await wl.getByRole("button", { name: "移除 edu.cn" }).click();
      await expect.poll(() => calls.whitelist.length).toBe(2);
      expect(calls.whitelist[1]).toMatchObject({ domains: ["springer.com"] });
      await expect(wl.getByText("edu.cn", { exact: true })).toHaveCount(0);
      await expect(wl.locator("li")).toHaveCount(1);

      // 保存失败：那一行不进列表（本地态不变），toast 报错
      await wl.getByRole("textbox").fill("bad-domain.invalid");
      await wl.getByRole("button", { name: "添加", exact: true }).click();
      await expect.poll(() => calls.whitelist.length).toBe(3);
      // ⚠ toast 视口在 DOM 里有两个实例（严格模式冲突），断言标题节点
      await expect(page.locator('[data-slot="toast-title"]')).toContainText("白名单保存失败");
      await expect(wl).not.toContainText("bad-domain.invalid");
    });

    test("同步状态指示：贯通底栏（左统计 / 中账号指示 / 右状态）（5.5）", async ({ page }) => {
      const calls = { flags: [], send: [], delete: [] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      const statusbar = page.locator('[data-slot="mail-statusbar"]');
      const status = statusbar.locator('[data-slot="mail-sync-status"]');
      await expect(status.locator('[data-slot="mail-sync-dot"]')).toHaveClass(/bg-emerald-600/);
      await expect(status.locator('[data-slot="mail-sync-latest"]')).toContainText("上次收到新邮件");
      // 左侧统计：桩数据已加载 5 封（默认 tab = 全部，含 s01 那封发件）、未读共 3（acc1=3 + acc2=0）
      await expect(statusbar.locator('[data-slot="mail-list-stats"]')).toHaveText("已加载 5 封 · 未读 3");
      // 状态指示收在底栏（全页仅此一处，工具栏不承载）
      await expect(page.locator('[data-slot="mail-sync-status"]')).toHaveCount(1);
      // 正常态没有告警文案（底栏右侧只有圆点 + 上次收到新邮件）
      await expect(page.locator('[data-slot="mail-sync-alert-text"]')).toHaveCount(0);
      // 读屏播报口径（2026-10-11）：可见那句文案（含每秒跳动的「N 分钟前」）**不是**
      // live region——否则读屏会跟着数字一遍一遍念，把「收到新邮件」的播报淹掉；
      // 只有问题类文案才是（见「同步连续失败」用例）。
      await expect(status.locator('[data-slot="mail-sync-latest"]')).not.toHaveAttribute("role", "status");

      // ---- 贯通：底栏左右缘分别与两栏面板对齐（不是只在左半区）----
      const geo = await page.evaluate(() => {
        const bar = document.querySelector('[data-slot="mail-statusbar"]')!.getBoundingClientRect();
        const list = document.querySelector('[data-slot="mail-pane-list"]')!.getBoundingClientRect();
        const detail = document.querySelector('[data-slot="mail-pane-detail"]')!.getBoundingClientRect();
        const stats = document.querySelector('[data-slot="mail-list-stats"]')!.getBoundingClientRect();
        const sync = document.querySelector('[data-slot="mail-sync-status"]')!.getBoundingClientRect();
        return { bar, list, detail, stats, sync };
      });
      expect(Math.abs(geo.bar.left - geo.list.left), "底栏左缘应与列表栏对齐").toBeLessThanOrEqual(1);
      expect(Math.abs(geo.bar.right - geo.detail.right), "底栏右缘应与详情栏对齐（贯通）").toBeLessThanOrEqual(1);
      // 分区位置：统计在左半（列表正下方）、同步状态在右半
      expect(geo.stats.left + geo.stats.width / 2, "列表统计应在底栏左半").toBeLessThan(
        geo.bar.left + geo.bar.width / 2,
      );
      expect(geo.sync.left + geo.sync.width / 2, "同步状态应在底栏右半").toBeGreaterThan(
        geo.bar.left + geo.bar.width / 2,
      );

      // ---- 账号指示（只读，2026-10-05 定稿）：选「全部账号」时列出正在合并的账号 ----
      const indicator = statusbar.locator('[data-slot="mail-statusbar-accounts"]');
      const rows = page.locator('[data-slot="mail-list"] > li');
      await expect(rows).toHaveCount(5); // 默认 tab = 全部（2026-10-10 第七轮起）
      await expect(indicator).toBeVisible();
      await expect(indicator).toContainText("主账号");
      await expect(indicator).toContainText("学校");
      await expect(indicator.locator("button")).toHaveCount(0); // 只读：不含任何按钮

      // 账号筛选的唯一入口 = 行 1 的下拉：选「学校」→ 列表只剩 acc2 的 2 封；指示随之隐藏
      const accountTrigger = page.locator('button[aria-label="按账号筛选"]');
      await accountTrigger.click();
      await page.getByRole("menuitem", { name: /学校/ }).click();
      await expect(rows).toHaveCount(2);
      await expect(accountTrigger).toContainText("学校");
      await expect(statusbar.locator('[data-slot="mail-list-stats"]')).toHaveText("已加载 2 封 · 未读 0");
      await expect(indicator).toHaveCount(0); // 选中具体账号时指示不显示（触发器已表明当前账号）
      // 回到「全部账号」→ 指示恢复
      await accountTrigger.click();
      await page.getByRole("menuitem", { name: /全部账号/ }).click();
      await expect(rows).toHaveCount(5); // 全部视图下的合并
      await expect(indicator).toBeVisible();

      // ---- 窄屏：账号指示让位（<40rem 隐藏；当前账号由工具栏触发器常显），底栏仍在 ----
      await page.setViewportSize({ width: 420, height: 900 });
      await expect(statusbar).toBeVisible();
      await expect(indicator).toBeHidden();
      // 窄屏详情视图：底栏整体隐藏（与右栏同规则）
      await rows.nth(1).locator("[data-mail-row]").click();
      await expect(page).toHaveURL(/\/mail\/message\//);
      await expect(statusbar).toBeHidden();
      await page.setViewportSize({ width: 1280, height: 720 });
    });

    test("同步状态指示：同步连续失败与同步错误进入告警态（5.5）", async ({ page }) => {
      const calls = { flags: [], send: [], delete: [] };
      await stubMailApi(page, calls, {
        mailagentd: {
          status: 200,
          body: {
            ok: false,
            threshold: 3,
            accounts: [
              {
                id: "agent",
                displayName: "Agent 信箱",
                email: "agent@mail.example.cn",
                lastOk: null,
                failures: 3,
                lastError: "AUTH failed",
                connected: false,
                alert: true,
              },
            ],
          },
        },
        webmail: {
          status: 200,
          body: {
            ok: true,
            accounts: [
              { id: "acc1", enabled: true, lastSync: null, lastError: "IMAP 连接被重置" },
              { id: "acc2", enabled: true, lastSync: new Date().toISOString(), lastError: null },
            ],
          },
        },
      });
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      // 两类问题一起出现：mailagentd 连续失败达阈值（agent 子系统）+ webmaild acc1 同步报错
      // （邮件同步本身）。
      // 底栏右侧**只完整显示一条**（2026-10-08 用户定稿），且优先级刻意把 agent 排在最后：
      // **邮件同步自身的问题占文案位**（用户 2026-10-08 指定「agent 服务不可达」只做图标，
      // 它不阻塞收信；而同步真的坏了必须一眼看见）。
      const status = page.locator('[data-slot="mail-sync-status"]');
      const primary = status.locator('[data-slot="mail-sync-primary"]');
      const alertText = status.locator('[data-slot="mail-sync-alert-text"]');
      // 账号在底栏统一用**备注名**（与同一行的 agent 图标同一个称呼，见 useSyncStatus 的 names），
      // 且备名带「」——光写「主账号」/「我」时读起来像用户本人在同步（2026-10-11 用户报）
      await expect(alertText).toHaveText("账号「主账号」合并视图同步失败：IMAP 连接被重置");
      // 播报：**问题类那句自己就是 live region**（正常态与回填进度则不是，见「贯通底栏」用例）
      await expect(alertText).toHaveAttribute("role", "status");
      // 邮件同步的告警是主状态时视觉：琥珀（色调在主状态容器上）
      await expect(primary).toHaveClass(/text-amber-700/);
      // agent 的问题缩成一枚图标，文案在 aria-label / 悬浮弹窗里
      const issue = status.locator('[data-slot="mail-sync-issue"]');
      await expect(issue).toHaveCount(1);
      const label = await issue.getAttribute("aria-label");
      expect(label).toContain("账号「Agent 信箱」连续 3 次同步失败");
      expect(label).toContain("从未成功");
      // 悬浮文字走**原生 title**（站内邮件界面通行的做法，2026-10-08 第二轮用户反馈）
      expect(await issue.getAttribute("title")).toContain("从未成功");
      // 不再有独立的展开告警条（顶部/上方都不该有）
      await expect(page.locator('[data-slot="mail-sync-alerts"]')).toHaveCount(0);
    });

    /**
     * 底栏告警文案的措辞与 NaN 兜底（2026-10-11 用户报「我已 NaN 天前未能同步」）。
     *
     * 旧文案 `"{name} 已 {time} 未能同步"` 有两个毛病：
     * ① `{name}` 是账号备名，光写「我」读起来像用户**本人**在同步，而不是名叫「我」的账号；
     * ② `{time}` 是时间点（「1 天前」），塞进「已 … 未能同步」这个要**时段**的句型里是病句
     *    （英文 `not synced for 1 day ago` 同样不通）。
     * 另外 `/health` 少给一个 `lastSync` 时，旧实现把 NaN 一路印进这句里——而它是
     * `role="status"`，读屏会把这句念出来。
     * 契约：账号名带「」、时间点是完整短语、任何情况下不出现 `NaN`。
     */
    test("底栏告警文案：账号名带引号、时间点是完整短语、非法时间戳不出 NaN", async ({ page }) => {
      const calls = { flags: [], send: [], delete: [] };
      const stale = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
      // ① lastSync 有效但陈旧（超过 15 分钟阈值）→ 「未能同步（最后成功 x 前）」
      await stubMailApi(page, calls, {
        webmail: {
          status: 200,
          body: {
            ok: true,
            accounts: [
              { id: "acc1", enabled: true, lastSync: stale, lastError: null, lastNewMail: null },
            ],
          },
        },
      });
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);
      await gotoReady(page, "/mail");

      const status = page.locator('[data-slot="mail-sync-status"]');
      const alertText = status.locator('[data-slot="mail-sync-alert-text"]');
      await expect(alertText).toHaveText("账号「主账号」未能同步（最后成功 1 天前）");
      // ⚠ 这句会被读屏念出来（role=status），「NaN」在盲人那里就是乱码
      await expect(alertText).not.toContainText("NaN");
      await expect(alertText).toHaveAttribute("role", "status");

      // ② `lastSync` 键整个缺失（后端少给字段 / 老版本）→ 不算 NaN，也不假装知道时间
      await page.route("**/api/mail/health", (route) =>
        route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            ok: true,
            accounts: [{ id: "acc1", enabled: true, lastError: null, lastNewMail: null }],
          }),
        }),
      );
      await gotoReady(page, "/mail");
      await expect(alertText).toContainText("账号「主账号」未能同步（从未成功）");
      await expect(alertText).not.toContainText("NaN");

      // ③ `lastNewMail` 给了坏串 + 同步本身健康 → 不许把坏串当成「上次收到新邮件 <乱码>」，
      //    退回基线文案「同步正常」
      await page.route("**/api/mail/health", (route) =>
        route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            ok: true,
            accounts: [
              {
                id: "acc1",
                enabled: true,
                lastSync: new Date().toISOString(),
                lastError: null,
                lastNewMail: "not-a-timestamp",
              },
            ],
          }),
        }),
      );
      await gotoReady(page, "/mail");
      await expect(status.locator('[data-slot="mail-sync-latest"]')).toHaveText("同步正常");
      await expect(status.locator('[data-slot="mail-sync-alert-text"]')).toHaveCount(0);
    });

    /**
     * 「邮件同步正常 + agent 后台不可达」——这是**最常见**的一屏（mailagentd 还没部署时
     * dev/生产都是这个样子，用户 2026-10-08 的截图就是它）。
     * 契约：文字位留给同步状态（绿点 + 上次收到新邮件），agent 只占一枚感叹号图标。
     */
    test("同步正常 + agent 告警：文字位留给同步状态，agent 只做图标", async ({ page }) => {
      const calls = { flags: [], send: [], delete: [] };
      await stubMailApi(page, calls, {
        mailagentd: {
          status: 200,
          body: {
            ok: false,
            threshold: 3,
            accounts: [
              {
                id: "agent",
                displayName: "Agent 信箱",
                email: "agent@mail.example.cn",
                lastOk: null,
                failures: 3,
                lastError: "AUTH failed",
                connected: false,
                alert: true,
              },
            ],
          },
        },
      });
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);
      await gotoReady(page, "/mail");

      const status = page.locator('[data-slot="mail-sync-status"]');
      // 主状态 = 同步正常（绿点 + 上次收到新邮件），**不是** agent 告警
      const primary = status.locator('[data-slot="mail-sync-primary"]');
      await expect(primary.locator('[data-slot="mail-sync-latest"]')).toContainText("上次收到新邮件");
      await expect(status.locator('[data-slot="mail-sync-alert-text"]')).toHaveCount(0);
      // agent 告警仍在（一枚琥珀感叹号），悬浮可看文案 —— 没有静默消失
      const issue = status.locator('[data-slot="mail-sync-issue"]');
      await expect(issue).toHaveCount(1);
      await expect(issue).toHaveClass(/text-amber-700/);
      await expect(issue).toHaveAttribute("aria-label", /账号「Agent 信箱」连续 3 次同步失败/);
      // 主状态在前、图标在右
      const primaryBox = (await primary.boundingBox())!;
      const issueBox = (await issue.boundingBox())!;
      expect(primaryBox.x).toBeLessThan(issueBox.x);
    });

    /**
     * 历史回填的进度显示与自动刷新（2026-10-08）。
     *
     * 背景：新加一个邮箱时，首轮同步以前是「从小到大逐封抓、整箱抓完才可见」，界面
     * 上完全看不出在干活（用户报「加载很久、看不到新邮箱的邮件」）。现在首轮是
     * 「最新优先、按块推进」，并且：
     * 1. `/health` 带 `backfill` 进度 → 底栏显示「正在同步历史邮件 x/y」（而不是把
     *    首次同步误报成「从未成功」的告警）；
     * 2. 回填期间列表每 15 秒静默重取，新抓到的邮件自己冒出来。
     * 这里锁定这两条契约（文案 key `mail.sync.backfilling` 的取值形态 + 静默刷新）。
     */
    test("历史回填：底栏显示进度、不误报告警，且列表自动刷新", async ({ page }) => {
      const calls = {
        flags: [],
        send: [],
        delete: [],
        listStore: undefined as unknown[] | undefined,
      };
      // acc1 正在回填（lastSync 仍是 null——首轮还没跑完），acc2 正常
      await stubMailApi(page, calls, {
        webmail: {
          status: 200,
          body: {
            ok: true,
            accounts: [
              {
                id: "acc1",
                enabled: true,
                lastSync: null,
                lastError: null,
                lastNewMail: null,
                backfill: {
                  remaining: 400,
                  total: 500,
                  done: 100,
                  folder: "INBOX",
                  folders: [{ path: "INBOX", remaining: 400, total: 500 }],
                },
              },
              {
                id: "acc2",
                enabled: true,
                lastSync: new Date().toISOString(),
                lastError: null,
                lastNewMail: null,
                backfill: null,
              },
            ],
          },
        },
      });
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);
      await gotoReady(page, "/mail");

      // 进度显示在底栏右侧（状态唯一显示位置）
      const status = page.locator('[data-slot="mail-sync-status"]');
      await expect(status.locator('[data-slot="mail-sync-backfill"]')).toHaveText(
        "正在同步历史邮件 100/500",
      );
      // 首次同步没跑完 ≠ 告警：`lastSync === null` 不再被判成「从未成功」
      await expect(page.locator('[data-slot="mail-sync-alert-text"]')).toHaveCount(0);

      // ---- 回填期间列表自动刷新（15s 一拍）----
      const rows = page.locator('[data-slot="mail-list"] > li');
      const before = await rows.count();
      // 模拟「后台又抓进来一封」：换掉列表桩的实时引用（⚠ 不能原地改 MAIL_LIST——
      // 它是模块级常量，被同一文件里其它用例共享）
      calls.listStore = [
        mailItem({
          messageId: "mid:backfilled@test.local",
          date: "2026-10-08T02:00:00.000Z",
          subject: "回填进来的旧邮件",
          fromAddr: "old@example.net",
          snippet: "历史回填",
          copies: [{ accountId: "acc1", folder: "INBOX", uid: 9001 }],
        }),
        ...MAIL_LIST,
      ];
      // 不手动刷新、不点任何按钮：等自动刷新把它带进来
      await expect(rows).toHaveCount(before + 1, { timeout: 25_000 });
      await expect(page.getByText("回填进来的旧邮件")).toBeVisible();
    });

    /**
     * 底栏右侧**只完整显示一条**、其余状态缩成图标（2026-10-08 用户定稿）。
     *
     * 用户当时的截图是：「⟳ 正在同步历史邮件 382/6520　⚠ agent 服务不可达」两段完整文案
     * 并排，又长又吵。要求：只完整显示一条、用绿色；其余状态缩成一枚图标（悬浮看文字）。
     * 第二轮又定：主状态排在**最左**（第一条），图标排它**右边**——反过来的话右边那枚
     * 感叹号像是「在修饰」同步文案，容易被读成「同步出问题了」。
     * 这里锁定：主状态 = 同步进度（绿色、第一条）、告警只剩一枚图标（文案在 title/aria-label）。
     */
    test("同步进行中：主状态在前（绿）、次级告警缩成一枚图标（文案在 title）", async ({ page }) => {
      const calls = { flags: [], send: [], delete: [] };
      await stubMailApi(page, calls, {
        mailagentd: {
          status: 200,
          body: {
            ok: false,
            threshold: 3,
            accounts: [
              {
                id: "agent",
                displayName: "Agent 信箱",
                email: "agent@mail.example.cn",
                lastOk: null,
                failures: 3,
                lastError: "AUTH failed",
                connected: false,
                alert: true,
              },
            ],
          },
        },
        webmail: {
          status: 200,
          body: {
            ok: true,
            accounts: [
              {
                id: "acc1",
                enabled: true,
                lastSync: null,
                lastError: null,
                lastNewMail: null,
                backfill: {
                  remaining: 400,
                  total: 500,
                  done: 100,
                  folder: "INBOX",
                  folders: [{ path: "INBOX", remaining: 400, total: 500 }],
                },
              },
              { id: "acc2", enabled: true, lastSync: new Date().toISOString(), lastError: null },
            ],
          },
        },
      });
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);
      await gotoReady(page, "/mail");

      const status = page.locator('[data-slot="mail-sync-status"]');
      const primary = status.locator('[data-slot="mail-sync-primary"]');
      // 主状态 = 同步进度（完整文案），绿色
      await expect(primary.locator('[data-slot="mail-sync-backfill"]')).toHaveText(
        "正在同步历史邮件 100/500",
      );
      await expect(primary).toHaveClass(/text-emerald-700/);
      // 告警不再占一整行文字（缩成图标了）
      await expect(status.locator('[data-slot="mail-sync-alert-text"]')).toHaveCount(0);

      // 告警图标：文案在 title / aria-label 里（悬浮即可看到，站内通行做法）
      const issue = status.locator('[data-slot="mail-sync-issue"]');
      await expect(issue).toHaveCount(1);
      expect(await issue.getAttribute("aria-label"), "图标悬浮文案 = 完整告警").toContain(
        "账号「Agent 信箱」连续 3 次同步失败",
      );
      expect(await issue.getAttribute("title")).toContain("账号「Agent 信箱」连续 3 次同步失败");

      // 顺序：主状态在**最左**（第一条），图标在它右边——否则感叹号读起来像在修饰同步文案
      const issueBox = (await issue.boundingBox())!;
      const primaryBox = (await primary.boundingBox())!;
      expect(primaryBox.x, "主状态在次级图标左边").toBeLessThan(issueBox.x);
      // 整组仍然贴底栏右端（图标是最右的那个元素）
      const barBox = (await page.locator('[data-slot="mail-statusbar"]').boundingBox())!;
      expect(
        barBox.x + barBox.width - (issueBox.x + issueBox.width),
        "状态指示器贴住底栏右端",
      ).toBeLessThan(24);
    });

    /**
     * 新增账号后底栏**当场**显示「正在首次同步邮件…」（2026-10-08 用户要求）。
     *
     * 背景：加完邮箱，后端立刻起一轮同步（先钉水位线、再按块倒序回填），但这段时间
     * `/health` 的 `backfill` 还没有 x/y 数字（第一块还没落库）——这一段旧实现里界面上
     * 完全不可见：① 状态刷新只靠轮询，加完账号要等下一拍才刷新；
     * ② `lastSync === null` 时底栏显示的是「上次收到新邮件 x 前」，与真相正好相反
     * （邮箱正在下载，界面却在说上一封信是什么时候到的）。
     * 这里锁定两条契约：加完账号立刻切到首次同步态，且抓取期间列表照常静默自动刷新。
     */
    test("新增账号：底栏立刻显示首次同步进度，列表自动刷新", async ({ page }) => {
      const calls = {
        flags: [],
        send: [],
        delete: [],
        accounts: [] as unknown[],
        listStore: undefined as unknown[] | undefined,
      };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);
      await gotoReady(page, "/mail");

      const status = page.locator('[data-slot="mail-sync-status"]');
      // 加账号之前：两个账号都同步过 → 正常态（绿点 + 上次收到新邮件）
      await expect(status.locator('[data-slot="mail-sync-latest"]')).toBeVisible();
      await expect(status.locator('[data-slot="mail-sync-first-sync"]')).toHaveCount(0);

      // 添加账号（与「账号管理」用例同一套操作）
      await page.getByRole("button", { name: "账号", exact: true }).click();
      const dialog = page.locator('[data-slot="dialog-content"]');
      await dialog.getByRole("button", { name: "添加账号" }).click();
      await dialog.getByLabel("备注名").fill("镜像");
      await dialog.getByLabel("邮箱地址").fill("mirror@example.com");
      await dialog.getByLabel("密码 / 授权码").fill("secret");
      await dialog.getByLabel("主机").first().fill("imap.example.com");
      await dialog.getByLabel("主机").nth(1).fill("smtp.example.com");
      await dialog.getByRole("button", { name: "测试并保存" }).click();
      await expect.poll(() => calls.accounts?.length).toBe(1);
      // 关掉弹窗腾出底栏（无需手动刷新页面、也不点任何同步按钮）
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);

      // ⚠ 关键断言：不等轮询，加完账号底栏立刻切到首次同步态
      await expect(status.locator('[data-slot="mail-sync-first-sync"]')).toHaveText(
        "正在首次同步邮件…",
      );
      // 首轮没跑完 ≠ 告警：不能显示「从未成功」那类故障文案
      await expect(status.locator('[data-slot="mail-sync-alert-text"]')).toHaveCount(0);
      // 也别再显示「上次收到新邮件 x 前」（此刻它读起来正好是反的）
      await expect(status.locator('[data-slot="mail-sync-latest"]')).toHaveCount(0);

      // ---- 抓取期间列表自动刷新（2s 一拍）----
      const rows = page.locator('[data-slot="mail-list"] > li');
      const before = await rows.count();
      calls.listStore = [
        mailItem({
          messageId: "mid:first-sync@test.local",
          date: "2026-10-08T03:00:00.000Z",
          subject: "新账号抓下来的第一封",
          fromAddr: "fresh@example.net",
          snippet: "首次同步",
          copies: [{ accountId: "mirror", folder: "INBOX", uid: 1 }],
        }),
        ...MAIL_LIST,
      ];
      // 不手动刷新、不点任何按钮：等自动刷新把它带进来
      await expect(rows).toHaveCount(before + 1, { timeout: 25_000 });
      await expect(page.getByText("新账号抓下来的第一封")).toBeVisible();
    });

    test("同步状态指示：两个后台服务都不可达时显示总告警（5.5）", async ({ page }) => {
      const calls = { flags: [], send: [], delete: [] };
      await stubMailApi(page, calls, {
        mailagentd: { status: 500, body: { error: "down" } },
        webmail: { status: 500, body: { error: "down" } },
      });
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      // 底栏右侧直接显示具体文案（2026-10-04 用户指定：把「同步异常」短标签换成
      // 「邮件后台服务不可达，新邮件同步已暂停」，底栏就是状态条、不再另开告警栏）
      const status = page.locator('[data-slot="mail-sync-status"]');
      await expect(status.locator('[data-slot="mail-sync-alert-text"]')).toHaveText(
        "邮件后台服务不可达，新邮件同步已暂停",
      );
      // 状态只在底栏：没有额外的告警条，也没有别处重复这句文案
      await expect(page.locator('[data-slot="mail-sync-alerts"]')).toHaveCount(0);
      await expect(page.getByText("邮件后台服务不可达，新邮件同步已暂停")).toHaveCount(1);
    });

    /**
     * 加载失败（2026-10-04 用户反馈）：列表接口 502 时只给友好文案 + 重试按钮，
     * **不回显 `webmaild_unreachable` 这类内部错误码**，也不能退化成「暂无邮件」空态
     * （那会让人以为真的没有邮件）。底栏统计同步隐藏（「已加载 0 封」同样是误导）。
     */
    test("列表加载失败：友好文案 + 重试，不回显内部错误码", async ({ page }) => {
      const calls = { flags: [], send: [], delete: [] };
      await stubMailApi(page, calls);
      // ⚠ 后注册的 route 优先：只拦 /messages（其余走 stubMailApi 的 fallback）
      let fail = true;
      await page.route("**/api/mail/messages*", (route) =>
        fail
          ? route.fulfill({
              status: 502,
              contentType: "application/json",
              body: JSON.stringify({ error: "webmaild_unreachable" }),
            })
          : route.fallback(),
      );
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      const empty = page.locator('[data-slot="mail-list-scroll"] [data-slot="empty"]');
      await expect(empty).toBeVisible();
      await expect(empty).toContainText("加载失败");
      await expect(empty).toContainText("邮件服务暂时不可用，请稍后重试");
      await expect(page.getByText("webmaild_unreachable")).toHaveCount(0);
      await expect(empty).not.toContainText("暂无邮件");
      // 底栏统计在失败态不显示（2026-10-05 起元素常驻占位、loading 时 invisible——
      // 卸载会让居中的账号指示横向抖动；断言「不可见」而非「不存在」）
      await expect(page.locator('[data-slot="mail-list-stats"]')).toBeHidden();

      // 重试：接口恢复后点「重试」→ 列表出现、统计回来（默认 tab = 全部，5 封）
      fail = false;
      await empty.getByRole("button", { name: "重试" }).click();
      await expect(page.locator('[data-slot="mail-list"] > li')).toHaveCount(5);
      await expect(page.locator('[data-slot="mail-list-stats"]')).toHaveText("已加载 5 封 · 未读 3");
    });

    /**
     * 收件 / 发件区分（2026-10-04 用户定稿）：列表首行名字位**永远是「对方」的纯名字**——
     * 收件显示发件人；发件（副本全在「已发送」类文件夹）显示收件人（多人补「等 N 人」），
     * 不带「发给 」前缀（用户反馈「文字前缀让列表密密麻麻」，改用视觉语言）。
     * 方向由头像右下角的箭头角标表达（↙ 收件 / ↗ 发件，双向都标）；「已发送」徽章已删，
     * 此用例锁定它不被加回。
     * 功能侧：发件邮件不显示「回复 / 回复全部 / 快速回复 / 存入通讯录」（对自己发出的邮件无意义，
     * 「转发」保留）。另外锁定「所在邮箱」一栏已删（用户反馈「没什么实际」）。
     */
    test("收件 / 发件区分：列表显示收件人 + 方向角标 + 动作差异", async ({ page }) => {
      const calls = { flags: [], send: [], delete: [] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      const rows = page.locator('[data-slot="mail-list"] > li');
      // ⚠ 2026-10-10 第七轮起默认 tab = 全部（含 s01 那封发件），不必再手动切
      await expect(rows).toHaveCount(5);
      // 末行（s01，副本只在「已发送」）名字位显示纯名字「张老师」、无「发给」前缀，
      // 角标 data-direction=sent；收件行角标 = received
      await expect(rows.nth(4)).toContainText("张老师");
      await expect(rows.nth(4)).not.toContainText("发给");
      await expect(rows.nth(4).locator('[data-slot="mail-direction-badge"]')).toHaveAttribute("data-direction", "sent");
      await expect(rows.nth(0).locator('[data-slot="mail-direction-badge"]')).toHaveAttribute("data-direction", "received");
      await expect(page.locator('[data-slot="mail-sent-badge"]')).toHaveCount(0);

      // 详情（发件邮件）：方向角标 = sent；回复 / 回复全部 / 快速回复全部不渲染；转发保留
      await rows.nth(4).locator("[data-mail-row]").click();
      await expect(page).toHaveURL(/\/mail\/message\//);
      const detail = page.locator('[data-slot="mail-pane-detail"]');
      const bar = page.locator('[data-slot="message-actions"]');
      await expect(detail.locator('[data-slot="mail-direction-badge"]')).toHaveAttribute("data-direction", "sent");
      await expect(bar.getByRole("link", { name: "转发", exact: true })).toBeVisible();
      await expect(bar.getByRole("link", { name: "回复", exact: true })).toHaveCount(0);
      // 「回复全部」现在是「回复」右侧那个 caret（分裂按钮）——发件邮件整组都不该出现
      await expect(bar.getByRole("button", { name: "回复全部", exact: true })).toHaveCount(0);
      // 回复组（官方 ButtonGroup）整体不该出现
      await expect(bar.locator('[data-slot="button-group"]')).toHaveCount(0);
      await expect(page.locator('[data-slot="mail-quick-reply"]')).toHaveCount(0);
      await expect(detail.locator('[data-slot="mail-sent-badge"]')).toHaveCount(0);
      // 「所在邮箱」一栏已删（勿加回）
      await expect(page.getByText("所在邮箱")).toHaveCount(0);
      // 未读/星标/删除仍在（发件邮件也是普通邮件）
      await expect(bar.getByRole("button", { name: "加星标" })).toBeVisible();
      await expect(bar.getByRole("button", { name: "删除", exact: true })).toBeVisible();

      // 收件邮件反过来：有回复、列表显示发件人、方向角标 = received
      await gotoReady(page, "/mail");
      await page.locator('[data-slot="mail-list"] > li').nth(1).locator("[data-mail-row]").click();
      await expect(
        page.locator('[data-slot="mail-pane-detail"] [data-slot="mail-direction-badge"]'),
      ).toHaveAttribute("data-direction", "received");
      await expect(
        page.locator('[data-slot="message-actions"]').getByRole("link", { name: "回复", exact: true }),
      ).toBeVisible();
      await expect(page.locator('[data-slot="mail-pane-detail"] [data-slot="mail-sent-badge"]')).toHaveCount(0);
    });

    /**
     * 发件判定的**首选依据是服务端随 copies 给出的 `specialUse`**（RFC 6154 标志位），
     * 文件夹名字只在服务端也给不出标志位时才作回退（lib/mail/kind.ts）。
     * 这里用一个**自定义名字**的文件夹（Outbox，不在任何常见名单里）验证：
     * 只看名字会判成收件，靠 specialUse 才判成发件。
     */
    test("发件判定优先用 specialUse：自定义文件夹名也识别为发件", async ({ page }) => {
      const calls = { flags: [], send: [], delete: [], listStore: undefined as unknown[] | undefined };
      await stubMailApi(page, calls);
      calls.listStore = [
        mailItem({
          messageId: "mid:outbox@test.local",
          subject: "自定义发件箱里的信",
          fromAddr: "me@mail.example.cn",
          fromName: "我",
          to: [{ name: "张老师", address: "zhang@example.com" }],
          snippet: "这封信发自一个自定义命名的发件箱",
          seen: true,
          copies: [{ accountId: "acc1", folder: "Outbox", uid: 77, specialUse: "\\Sent" }],
          accounts: ["acc1"],
        }),
      ];
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);
      await gotoReady(page, "/mail");

      const rows = page.locator('[data-slot="mail-list"] > li');
      await expect(rows).toHaveCount(1);
      // 发件：名字位显示收件人「张老师」，角标方向 = sent
      await expect(rows.nth(0)).toContainText("张老师");
      await expect(rows.nth(0).locator('[data-slot="mail-direction-badge"]')).toHaveAttribute(
        "data-direction",
        "sent",
      );
    });

    test("写邮件：?to= 预填收件人 + 通讯录自动补全选中", async ({ page }) => {
      const calls = { flags: [], send: [], delete: [] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      // ?to= 预填
      await gotoReady(page, "/mail/compose?to=boss@example.com");
      const toInput = page.locator("#mail-to");
      // 2026-10-29 第二轮：预填的收件人直接渲染成 chip（不可局部编辑）
      await expect(toInput).toHaveValue("");
      await expect(toInput.locator("..").locator('[data-slot="recipient-chip"]').first()).toContainText(
        "boss@example.com",
      );

      // 自动补全：输入 zhang → 建议出现 → Enter 选中第一项
      await toInput.fill("zhang");
      const suggestions = page.locator('[data-slot="recipient-suggestions"]');
      await expect(suggestions).toBeVisible();
      await expect(suggestions.getByRole("option")).toHaveCount(1);
      await expect(suggestions).toContainText("张老师");
      await toInput.press("Enter");
      // 2026-10-29 第二轮：补全选中后收件人变成一个**整体 chip**（备注名 + 地址），
      // 输入框清空等下一个人（chip 不可局部编辑，见「不可拆开的 chip」用例）
      const toChips = page.locator("#mail-to").locator("..").locator('[data-slot="recipient-chip"]');
      // 预填的 boss@ + 刚选中的张老师 = 两条，后者排在最后
      await expect(toChips).toHaveCount(2);
      await expect(toChips.nth(1)).toContainText("张老师");
      await expect(toChips.nth(1)).toContainText("zhang@example.com");
      await expect(toInput).toHaveValue("");
      await expect(suggestions).toHaveCount(0);
    });

    test("写邮件：收件人是不可拆开的 chip（分隔符提交 / 退格整条删 / 只能整条移除）", async ({
      page,
    }) => {
      const calls = { flags: [], send: [], delete: [] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail/compose");
      const to = page.locator("#mail-to");
      const chips = to.locator("..").locator('[data-slot="recipient-chip"]');

      // 输入逗号 = 提交：分隔符之前的人全部变成 chip，输入框只留“下一个地址”
      await to.click();
      await to.pressSequentially("a@example.com, b@example.com, ");
      await expect(chips).toHaveCount(2);
      await expect(to).toHaveValue("");
      // chip 是整块 DOM（名字 + 地址 + 移除按钮），里面没有任何可编辑/可选中改写的输入框
      await expect(chips.first().locator("input, textarea, [contenteditable='true']")).toHaveCount(0);

      // 输入框为空时退格 = 整条删掉最后一个 chip
      await to.press("Backspace");
      await expect(chips).toHaveCount(1);

      // × 移除按钮：整条移除，不涉及改字
      await page.getByRole("button", { name: "移除 a@example.com" }).click();
      await expect(chips).toHaveCount(0);
      await expect(to).toHaveValue("");

      // 单个地址失焦即提交成 chip（否则又是一个能被光标插进去改一半的纯文本）
      await to.fill("c@example.com");
      await page.locator("#mail-subject").click();
      await expect(chips).toHaveCount(1);
      await expect(chips.first()).toContainText("c@example.com");
    });

    test("详情页：发件人一键存入通讯录，已存显示勾标", async ({ page }) => {
      const calls = { flags: [], send: [], delete: [], contacts: [] as unknown[] };
      await stubMailApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail");
      // 打开 w01（发件人张老师 <zhang@example.com>，未存通讯录）
      await page.locator('[data-slot="mail-list"] > li').nth(3).locator("[data-mail-row]").click();
      await expect(page).toHaveURL(/\/mail\/message\//);

      const saveBtn = page.getByRole("button", { name: "存入通讯录" });
      await expect(saveBtn).toBeVisible();
      await saveBtn.click();
      await expect.poll(() => calls.contacts.length).toBe(1);
      expect(calls.contacts[0]).toMatchObject({
        method: "POST",
        body: { name: "张老师", email: "zhang@example.com" },
      });
      // 存入后切换为「已在通讯录」勾标
      await expect(page.getByLabel("已在通讯录")).toBeVisible();
      await expect(page.getByRole("button", { name: "存入通讯录" })).toHaveCount(0);
    });
  });
});

// ---- /mail/agent 只读入口打桩（MAIL-AGENT.md 第八节第 5 步；数据形状对应 mailagentd /agent/* 端点）----

const AGENT_TIMELINE = [
  {
    messageId: "mid:agent-report-1@test.local",
    date: "2026-09-26T13:00:00.000Z",
    direction: "out",
    subject: "今日汇总",
    fromAddr: "agent@mail.example.cn",
    fromName: "agent",
    toJson: "[]",
    snippet: "重要 1 封，原信附后",
    truncated: false,
    folders: ["Sent"],
    seen: true,
  },
  {
    messageId: "mid:m1@test.local",
    date: "2026-09-25T01:00:00.000Z",
    direction: "in",
    subject: "面试通知",
    fromAddr: "hr@example.com",
    fromName: "HR",
    toJson: "[]",
    snippet: "周五下午三点",
    truncated: false,
    folders: ["INBOX"],
    seen: false,
  },
];

const AGENT_DETAIL = {
  headersRaw:
    "From: =?UTF-8?B?YWdlbnQ=?= <agent@mail.example.cn>\r\nMessage-ID: <agent-report-1@test.local>\r\nSubject: =?UTF-8?B?5pel5oql5Yy65aSA?=",
  subject: "今日汇总",
  from: "agent <agent@mail.example.cn>",
  date: "2026-09-26T13:00:00.000Z",
  messageId: "mid:agent-report-1@test.local",
  parts: [
    { kind: "text", contentType: "text/plain", size: 40 },
    { kind: "attachment", contentType: "message/rfc822", size: 900, filename: "original.eml" },
  ],
  text: "今日汇总：重要 1 封。原信附后，供核对。",
  rfc822: [{ index: 0, filename: "original.eml", size: 900 }],
  direction: "out",
  copies: [{ accountId: "agent", folder: "Sent", uid: 5, flags: "\\Seen" }],
  judgment: null,
  reasoningCount: 0,
};

const AGENT_RFC822 = {
  headersRaw: "From: 教授 <prof@example.edu>\r\nMessage-ID: <paper-invite@test.local>",
  subject: "特刊投稿邀请",
  from: "教授 <prof@example.edu>",
  date: "2026-09-26T01:30:00.000Z",
  messageId: "mid:paper-invite@test.local",
  parts: [
    { kind: "text", contentType: "text/plain", size: 30 },
    { kind: "html", contentType: "text/html", size: 120 },
  ],
  text: "下个月截止的特刊，欢迎你投稿。",
  rfc822: [],
};

function stubMailAgentApi(
  page: Page,
  calls: { pending: { id: number; action: string }[]; ledger?: number },
  /**
   * 故障注入（2026-10-10 第十二轮）：状态码按请求实时读取，用例可中途改。
   * undefined/0 = 正常。
   */
  faults?: { timeline?: number; message?: number; ledger?: number },
) {
  let pendingItems = [
    { id: 7, created_at: "2026-09-26T12:00:00.000Z", to_json: '["someone@example.org"]', subject: "代发确认", text: "请确认是否发出这封邮件。" },
  ];
  return page.route("**/api/mail/agent/**", (route) => {
    const url = new URL(route.request().url());
    const path = decodeURIComponent(url.pathname.replace(/^\/api\/mail\/agent/, ""));
    const json = (body: unknown) =>
      route.fulfill({ contentType: "application/json", body: JSON.stringify(body) });
    const fail = (status: number) =>
      route.fulfill({
        status,
        contentType: "application/json",
        body: JSON.stringify({ error: status === 401 ? "unauthorized" : "mailagentd_unreachable" }),
      });

    if (faults?.timeline && path === "/timeline") return fail(faults.timeline);
    if (faults?.message && path.startsWith("/message/") && !path.endsWith("/eml") && !path.includes("/rfc822/"))
      return fail(faults.message);

    if (path === "/timeline") return json({ items: AGENT_TIMELINE, next: null });
    if (path === "/judgments") {
      return json({
        items: [
          {
            message_id: "mid:m1@test.local",
            verdict: "important",
            labels_json: '["todo"]',
            confidence: 0.9,
            model: "test-model",
            prompt_version: "judge-v1",
            judged_at: "2026-09-26T10:00:00.000Z",
            subject: "面试通知",
            from_addr: "hr@example.com",
            date: "2026-09-25T01:00:00.000Z",
          },
        ],
        next: null,
      });
    }
    if (path === "/reasoning") {
      return json({
        items: [
          {
            id: 1,
            run_kind: "run",
            trace: "真实推理过程",
            summary: "需要站主处理",
            model: "test-model",
            prompt_version: "judge-v1",
            tokens: 123,
            started_at: "2026-09-26T10:00:00.000Z",
            finished_at: "2026-09-26T10:00:02.000Z",
          },
        ],
      });
    }
    if (path === "/ledger") {
      calls.ledger = (calls.ledger ?? 0) + 1;
      if (faults?.ledger) return fail(faults.ledger);
      return json({
        items: [
          { id: 3, ts: "2026-09-26T10:00:01.000Z", tool: "read_message", ok: 1, message_id: "mid:m1@test.local", detail_json: "{}", error: null },
        ],
      });
    }
    if (path === "/pending-sends") return json({ items: pendingItems });
    const pendingMatch = path.match(/^\/pending-sends\/(\d+)\/(confirm|discard)$/);
    if (pendingMatch && route.request().method() === "POST") {
      calls.pending.push({ id: Number(pendingMatch[1]), action: pendingMatch[2] });
      pendingItems = [];
      return json(pendingMatch[2] === "confirm" ? { ok: true, sent: 1 } : { discarded: true });
    }
    if (path === "/message/mid:agent-report-1@test.local") return json(AGENT_DETAIL);
    if (path === "/message/mid:agent-report-1@test.local/rfc822/0") return json(AGENT_RFC822);
    if (path === "/message/mid:agent-report-1@test.local/eml") {
      return route.fulfill({
        contentType: "message/rfc822",
        headers: { "content-disposition": 'attachment; filename="agent-report-1.eml"' },
        body: "From: agent <agent@mail.example.cn>\r\n\r\n今日汇总",
      });
    }
    return json({ error: `未打桩的端点: ${path}` });
  });
}

test.describe("agent 邮件入口（/mail/agent）", () => {
  test("游客：页面重定向到登录页，API 一律 401", async ({ page }) => {
    await page.goto("/mail/agent", { waitUntil: "domcontentloaded" });
    await expect(page).toHaveURL(/\/login$/);
    const res = await page.request.get("/api/mail/agent/timeline");
    expect(res.status()).toBe(401);
  });

  test.describe("登录态（API 打桩）", () => {
    test.skip(!totpSecret, "未配置 TOTP_SECRET，跳过登录测试");

    /**
     * agent 后台不可达（2026-10-10 第十二轮）。
     *
     * 起因：`/mail/agent` 的整页错误态此前只有一行灰字「加载失败」——不说清是谁挂了、
     * 也没有重试入口（只能刷新整页）。契约：图标 + 标题 + **指向 agent 后台**的说明
     * （不是「邮件服务」，agent 挂了不影响收发信）+ 「重试」，且重试能真的恢复。
     */
    test("时间线不可达：说明指向 agent 后台，重试可原地恢复", async ({ page }) => {
      const faults: { timeline?: number } = { timeline: 502 };
      await stubMailAgentApi(page, { pending: [] }, faults);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail/agent");
      await expect(page.locator("main")).toContainText("加载失败");
      await expect(page.locator("main")).toContainText("agent 后台服务暂时不可用");
      await expect(page.locator("main")).not.toContainText("邮件服务暂时不可用");

      faults.timeline = undefined; // 后台恢复
      await page.getByRole("button", { name: "重试" }).click();
      await expect(page.locator('[data-slot="agent-timeline"] li')).toHaveCount(2);
    });

    /**
     * agent 详情不可达（2026-10-10 第十二轮）。
     *
     * 起因：`openMessage` 里 `if (res.ok) setDetail(...)` ——失败**什么都不做**，`detail`
     * 一直是 null，于是弹窗永远转圈：没有错误、没有重试、也不会自动关（边界取证时实测，
     * 只能手动 ✕）。契约：弹窗里给错误态 + 重试。
     */
    test("详情不可达：弹窗给错误与重试，不再永远转圈", async ({ page }) => {
      const faults: { message?: number } = { message: 502 };
      await stubMailAgentApi(page, { pending: [] }, faults);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail/agent");
      await page.locator('[data-slot="agent-timeline"] li button').first().click();
      const dialog = page.getByRole("dialog");
      await expect(dialog).toContainText("加载失败");
      await expect(dialog).toContainText("agent 后台服务暂时不可用");
      const retry = dialog.getByRole("button", { name: "重试" });
      await expect(retry).toBeVisible();

      faults.message = undefined; // 后台恢复
      await retry.click();
      await expect(dialog).toContainText("完整头部");
    });

    test("时间线：方向徽章 + 详情弹窗（头部/结构/正文）+ rfc822 就地展开 + 无写入口", async ({ page }) => {
      const calls = { pending: [] as { id: number; action: string }[] };
      await stubMailAgentApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      // /mail 主页的专门入口链接（与页面 h1 同名，用户 2026-10 要求统一为「agent 邮件」）
      await gotoReady(page, "/mail");
      await page.getByRole("link", { name: "agent 邮件" }).click();
      await expect(page).toHaveURL(/\/mail\/agent$/);

      // 页头（4.13）：本次页 h1 + 左上角「返回邮箱」（不是右上角、不叫「返回收件箱」）
      await expect(page.getByRole("heading", { name: "agent 邮件", level: 1 })).toBeVisible();
      const agentBack = page.getByRole("link", { name: "返回邮箱" });
      await expect(agentBack).toBeVisible();
      const agentH1 = (await page.getByRole("heading", { level: 1 }).boundingBox())!;
      const agentBackBox = (await agentBack.boundingBox())!;
      expect(agentBackBox.y, "返回入口在标题上方").toBeLessThan(agentH1.y);

      // 时间线：收 + 发合并，方向徽章正确（4.9：按「今天/昨天/更早」分组，
      // 桩数据均为更早 → 同一组内顺序不变）
      const timeline = page.locator('[data-slot="agent-timeline"]');
      await expect(timeline).toContainText("更早");
      const rows = timeline.locator("li");
      await expect(rows).toHaveCount(2);
      await expect(rows.nth(0).locator('[data-slot="agent-dir-badge"]')).toContainText("发");
      await expect(rows.nth(1).locator('[data-slot="agent-dir-badge"]')).toContainText("收");
      await expect(rows.nth(1)).toContainText("面试通知");

      // 点开详情：完整头部原文 / MIME 结构 / 正文 / 下载链接
      await rows.nth(0).locator("button").click();
      const dialog = page.locator('[data-slot="dialog-content"]');
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText("Message-ID: <agent-report-1@test.local>");
      await expect(dialog.locator('[data-slot="agent-parts"]')).toContainText("message/rfc822");
      await expect(dialog).toContainText("今日汇总：重要 1 封");
      const download = dialog.getByRole("link", { name: "下载 .eml 原件" });
      await expect(download).toHaveAttribute(
        "href",
        `/api/mail/agent/message/${encodeURIComponent("mid:agent-report-1@test.local")}/eml`,
      );

      // rfc822 就地展开：内嵌邮件同构展示，且不出现任何远程内容
      await dialog.getByRole("button", { name: /展开内嵌邮件/ }).click();
      const inner = dialog.locator('[data-slot="agent-rfc822"]');
      await expect(inner).toContainText("特刊投稿邀请");
      await expect(inner).toContainText("prof@example.edu");
      await expect(inner).toContainText("欢迎你投稿");
      await expect(inner.locator("img")).toHaveCount(0);

      // 只读原则：整页没有任何写操作入口（无回复/无标记/无 compose）
      await expect(page.locator('a[href*="/mail/compose"]')).toHaveCount(0);
      await expect(dialog.getByRole("button", { name: /回复|转发|标为/ })).toHaveCount(0);
    });

    test("台账：待确认 POST 确认、判定展开拉推理（两种文本分开）、工具调用台账", async ({ page }) => {
      const calls = { pending: [] as { id: number; action: string }[], ledger: 0 };
      await stubMailAgentApi(page, calls);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail/agent");
      await page.getByRole("tab", { name: "处理记录" }).click();

      // 台账三段 Card 分区（4.9）
      await expect(page.getByText("待确认外发", { exact: true })).toBeVisible();
      await expect(page.getByText("判定", { exact: true })).toBeVisible();
      await expect(page.getByText("工具调用记录", { exact: true })).toBeVisible();

      // 先等台账初次加载完成，并记下请求数——后面的「确认后刷新」以它为基准。
      // ⚠ 不能只用 `>= 2`：初次挂载的请求可能晚于确认动作，那样即使不刷新也会假绿。
      const ledger = page.locator('[data-slot="agent-ledger"]');
      await expect(ledger).toContainText("read_message");
      const ledgerBefore = calls.ledger;

      // 待确认队列：确认发出（页面唯二的 POST，人操作）
      const pending = page.locator('[data-slot="agent-pending"]');
      await expect(pending).toContainText("代发确认");
      await pending.getByRole("button", { name: "确认发出" }).click();
      await expect.poll(() => calls.pending).toEqual([{ id: 7, action: "confirm" }]);
      await expect(pending).toContainText("没有待确认的外发");
      // 确认发出会在服务端落一条工具调用记录：同页的台账要自己重取（不是切页才更新）
      await expect
        .poll(() => calls.ledger, { message: "确认后台账应重新拉取" })
        .toBeGreaterThan(ledgerBefore);

      // 判定列表：展开后才拉推理；trace 与 summary 分开展示并带 model/prompt_version
      const judgments = page.locator('[data-slot="agent-judgments"]');
      await judgments.getByRole("button").first().click();
      const reasoning = judgments.locator('[data-slot="agent-reasoning"]');
      await expect(reasoning).toContainText("模型推理");
      await expect(reasoning).toContainText("真实推理过程");
      await expect(reasoning).toContainText("处理说明（agent 自述，仅供参考）");
      await expect(reasoning).toContainText("需要站主处理");
      await expect(reasoning).toContainText("test-model · judge-v1");

      // 工具调用台账
      await expect(ledger).toContainText("read_message");
      await expect(ledger).toContainText("mid:m1@test.local");
    });

    /**
     * 台账读取失败 ≠「暂无工具调用」（2026-10-17 审计）：失败要给出可重试的错误态，
     * 不能把「服务挂了」画成「确实没有任何调用记录」。
     */
    test("工具调用台账读取失败：错误态 + 重试，不显示成「暂无工具调用」", async ({ page }) => {
      const calls = { pending: [] as { id: number; action: string }[], ledger: 0 };
      const faults: { ledger?: number } = { ledger: 502 };
      await stubMailAgentApi(page, calls, faults);
      const code = new TOTP({ secret: totpSecret! }).generate();
      await loginWithCode(page, code);

      await gotoReady(page, "/mail/agent");
      await page.getByRole("tab", { name: "处理记录" }).click();
      const ledger = page.locator('[data-slot="agent-ledger"]');
      await expect(ledger).toContainText("agent 后台服务暂时不可用");
      await expect(ledger).not.toContainText("暂无工具调用");

      faults.ledger = undefined;
      await ledger.getByRole("button", { name: "重试" }).click();
      await expect(ledger).toContainText("read_message");
    });
  });
});

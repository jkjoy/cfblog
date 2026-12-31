# Cloudflare 控制台安全与免费额度优化配置指南

CFBlog 已在代码层内置了内存缓存、Workers Cache API、静态资源直出（`run_worker_first = false`）、应用层防爆破与安全响应头。但要将 **Cloudflare Workers 免费版（100,000 次请求/天、10ms CPU/次）** 的可用性发挥到极致，还需要配合 Cloudflare Dashboard 控制台规则。

> **核心原则**：请求一旦进入 Worker（即便命中代码里的 `caches.default`），就已经消耗 **1 次 Worker 请求**。通过配置下方的 **Cache Rules**、**R2 自定义域** 和 **WAF 规则**，可以让绝大部分正常流量、图片流量和恶意扫描在**进入 Worker 之前**就被边缘节点处理或拦截，从而实现 **0 Worker 请求消耗**。

## 前置条件

以下控制台规则全部依赖 **Cloudflare 免费版自定义域名（Zone）**，且 DNS 记录需开启 **小黄云（Proxied）**。

- `*.workers.dev` 默认域名无法配置 Zone 级 Cache Rules、Redirect Rules 和 WAF 规则，生产环境请务必为 Worker 绑定自定义域名。

---

## 一、配置 Cache Rules（核心：减少 80%~95% Worker 请求）

Cloudflare 默认不会缓存 HTML 页面。CFBlog 已经为公开页面输出了标准缓存头（如 `public, max-age=60, s-maxage=3600, stale-while-revalidate=86400`），只需在控制台开启尊重源站缓存头即可让 CDN 直接承接前台流量。

进入 Cloudflare Dashboard -> 选择你的域名 -> **Caching** -> **Cache Rules** -> **Create rule**（免费版含 10 条规则）。

### 规则 1：缓存公开页面、RSS、Sitemap 与 Robots

- **Rule name**：`CFBlog Public Pages Cache`
- **When incoming requests match**：选择 **Custom filter expression**，点击 **Edit expression** 粘贴：

```text
(http.request.method eq "GET") and
(not starts_with(http.request.uri.path, "/wp-admin")) and
(not starts_with(http.request.uri.path, "/admin")) and
(not starts_with(http.request.uri.path, "/wp-json")) and
(not starts_with(http.request.uri.path, "/media/")) and
(not contains(http.request.uri.query, "q=")) and
(not contains(http.cookie, "auth_token=")) and
(not any(http.request.headers["authorization"][*] ne ""))
```

- **Then...（缓存配置）**：
  - **Cache eligibility**：`Eligible for cache`
  - **Edge TTL**：选择 `Use cache-control header if present, bypass cache if not`
  - **Browser TTL**：选择 `Respect origin`
  - **Cache Key**（可选）：保持默认即可；若担心推广参数（`utm_*`、`fbclid` 等）降低命中率，可在 Cache Key 中忽略无关查询参数（但需保留 `page` 与 `view`）。

> **说明**：
> - 未登录访客访问首页、文章页、归档、分类、标签、友链、动态、`/rss.xml`、`/sitemap.xml`、`/robots.txt` 时，首次请求触发 Worker 并写入 CDN 边缘缓存，后续在 `s-maxage` 时间内直接由 CDN 返回，**不再触发 Worker**。
> - 管理员登录后台后浏览器带有 `auth_token=` Cookie，会自动绕过该规则，实时看到最新内容。
> - 代码已对 `/wp-json/wp/v2/settings/admin` 强制设置 `Cache-Control: private, no-store`，且上方表达式已排除 `/wp-json`，不会泄露后台接口数据。

### 规则 2（可选）：缓存公开只读 REST API

如果你有外部 Headless 前端（如 Akina / Paper 主题）直接请求 `/wp-json/wp/v2/*`，可以再建一条规则缓存公开只读接口：

- **Rule name**：`CFBlog Public Read API Cache`
- **Expression**：

```text
(http.request.method eq "GET") and
(
  http.request.uri.path eq "/wp-json" or
  http.request.uri.path eq "/wp-json/" or
  http.request.uri.path eq "/wp-json/wp/v2" or
  http.request.uri.path eq "/wp-json/wp/v2/posts" or
  http.request.uri.path eq "/wp-json/wp/v2/pages" or
  http.request.uri.path eq "/wp-json/wp/v2/categories" or
  http.request.uri.path eq "/wp-json/wp/v2/tags" or
  http.request.uri.path eq "/wp-json/wp/v2/links" or
  http.request.uri.path eq "/wp-json/wp/v2/link-categories" or
  http.request.uri.path eq "/wp-json/wp/v2/moments" or
  http.request.uri.path eq "/wp-json/wp/v2/settings"
) and
(not contains(http.request.uri.query, "search=")) and
(not contains(http.cookie, "auth_token=")) and
(not any(http.request.headers["authorization"][*] ne ""))
```

- **Then...**：
  - **Cache eligibility**：`Eligible for cache`
  - **Edge TTL**：`Use cache-control header if present, bypass cache if not`
  - **Browser TTL**：`Respect origin`

---

## 二、R2 自定义域 + 媒体直出（图片 0 Worker 请求）

如果未配置 R2 自定义域名，文章配图和动态九宫格图都会走 `/media/*`，**每加载一张图片就会消耗 1 次 Worker 请求**。开启 R2 自定义域后，媒体流量全部由 R2 + Cloudflare CDN 直接承载。

### 1. 给 R2 存储桶绑定自定义域名

1. 进入 Cloudflare Dashboard -> **R2 Object Storage** -> 选择你的存储桶（默认 `cfblog-media`）。
2. 打开 **Settings** -> **Public Access** -> **Custom Domains** -> 点击 **Connect Domain**。
3. 输入独立媒体子域名（例如 `media.yourdomain.com`）并确认，Cloudflare 会自动添加 DNS 记录与 SSL 证书。

### 2. 在 CFBlog 后台启用媒体 CDN 地址

1. 登录 `/wp-admin` -> **设置** -> **常规**。
2. 在 **媒体 CDN 地址（Media CDN URL）** 中填入：`https://media.yourdomain.com`（末尾无需斜杠），保存设置。
3. 保存后，前台渲染的文章正文图片、封面图、动态图片及媒体 API 返回的 `source_url` 都会自动改写为该域名。

### 3. （可选）旧 `/media/*` 链接在边缘直接 301 重定向

如果站外或旧内容里仍有 `https://yourdomain.com/media/...` 链接，建议用 **Redirect Rules** 直接在进入 Worker 之前完成 301 重定向：

1. 进入域名控制台 -> **Rules** -> **Redirect Rules** -> **Create rule**。
2. **When incoming requests match**：`Custom filter expression`：

```text
starts_with(http.request.uri.path, "/media/")
```

3. **Then...**：
   - **Type**：`Dynamic`
   - **Expression**：`concat("https://media.yourdomain.com/", substring(http.request.uri.path, 7))`
   - **Status code**：`301`

---

## 三、WAF 防护规则（在 Worker 之外拦截扫描与爆破）

互联网上大量自动化扫描器会持续探测 WordPress / PHP 路径。直接在 WAF 拦截可以同时提升安全性并省下大量无效 Worker 请求。

### 1. WAF Custom Rules（免费版含 5 条）

进入域名控制台 -> **Security** -> **WAF** -> **Custom rules** -> **Create rule**。

#### 规则 A：拦截常见漏洞与敏感文件扫描

- **Rule name**：`Block Scanner Probes`
- **Expression**：

```text
(ends_with(lower(http.request.uri.path), ".php")) or
(starts_with(lower(http.request.uri.path), "/.env")) or
(starts_with(lower(http.request.uri.path), "/.git")) or
(starts_with(lower(http.request.uri.path), "/wp-includes")) or
(starts_with(lower(http.request.uri.path), "/wp-content")) or
(lower(http.request.uri.path) in {"/wp-login" "/xmlrpc" "/phpmyadmin" "/pma" "/adminer"})
```

- **Action**：`Block`

#### 规则 B（推荐）：加固 `/wp-admin` 与登录接口访问

- **Rule name**：`Protect Admin & Login`
- **Expression**：

```text
(
  starts_with(http.request.uri.path, "/wp-admin") or
  http.request.uri.path eq "/wp-json/wp/v2/users/login"
) and (cf.threat_score gt 10)
```

- **Action**：`Managed Challenge`

> **进阶建议**：如果只有你本人管理博客，也可以在 **Zero Trust -> Access -> Applications**（免费版支持 50 个用户）中为 `/wp-admin` 加上一层 Cloudflare Access 邮箱一次性验证码登录保护，几乎可以彻底杜绝后台被扫描和爆破。

### 2. WAF Rate Limiting Rule（免费版含 1 条）

虽然代码内部已对登录接口做了 D1 限流，但高频爆破请求仍会消耗 Workers 10ms CPU 与每日请求数。强烈建议把免费版的 1 条 Rate Limiting 规则用在登录接口上：

1. 进入域名控制台 -> **Security** -> **WAF** -> **Rate limiting rules** -> **Create rule**。
2. **Rule name**：`Rate Limit Login`
3. **Expression**：

```text
(http.request.method eq "POST") and (http.request.uri.path eq "/wp-json/wp/v2/users/login")
```

4. **When rate exceeds**：`5 requests` per `10 seconds`（按 **IP** 统计）。
5. **Then take action**：`Block` for `10 seconds`。

### 3. 开启 Bot Fight Mode 与 Turnstile

- **Bot Fight Mode**（免费）：进入 **Security** -> **Bots** -> 开启 **Bot Fight Mode**，自动拦截简单自动化脚本。
- **Turnstile 评论人机验证**（免费）：在 Cloudflare 控制台创建 Turnstile 小组件后，进入 `/wp-admin -> 设置 -> 评论`，填入 `Site Key` / `Secret Key` 并开启 `启用 Turnstile 验证`。

---

## 四、部署与配置验证清单

完成上述配置后，建议用命令行快速验证缓存与安全头是否生效：

### 1. 验证前台已命中 Cloudflare CDN 缓存

连续执行两次（注意不要带 Cookie）：

```bash
curl -I https://yourdomain.com/
```

检查响应头：
- 第一次：`CF-Cache-Status: MISS`（或 `EXPIRED`）
- 第二次：`CF-Cache-Status: HIT`（说明已由 CDN 直接返回，**0 Worker 消耗**）
- 包含：`Cache-Control: public, max-age=60, s-maxage=3600, stale-while-revalidate=86400`

### 2. 验证管理员设置接口不会被缓存

```bash
curl -I https://yourdomain.com/wp-json/wp/v2/settings/admin
```

检查响应状态为 `401`（未登录时），已登录状态下响应头必须为：
- `Cache-Control: private, no-store`

### 3. 验证扫描路径已被 WAF 拦截

```bash
curl -I https://yourdomain.com/wp-login.php
```

预期返回 `403 Forbidden`（Cloudflare WAF 直接拦截，不触发 Worker）。

### 4. 验证媒体资源直连 R2 自定义域

在文章或动态页面审查图片 `src`，应指向 `https://media.yourdomain.com/uploads/...`，而非 `https://yourdomain.com/media/...`。

### 5. 其它免费额度小贴士

- **发布新文章后的缓存更新**：开启 Cache Rules 后，CDN 最多缓存 1 小时（`s-maxage=3600`）。如需发布后立刻让所有人看到，可在 Cloudflare Dashboard -> **Caching** -> **Configuration** 点击 **Purge Everything**（或按 URL 清除）。
- **统计分析**：推荐在控制台开启免费的 **Cloudflare Web Analytics**，完全不消耗 Worker 请求和 D1 写入。
- **日志采样**：`wrangler.toml` 已将 `observability.logs.head_sampling_rate` 设为 `0.1`，可避免免费版每日 20 万条日志额度过快耗尽。

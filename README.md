# 逐笔雷达 · 手机本地版（PWA）

纯前端版本：页面直接请求 Binance 公共行情接口，指标与统计在手机浏览器里计算，**不需要任何服务器**。
可以添加到 iPhone 主屏幕，像 App 一样全屏打开，断网时可以打开页面外壳。

## 文件结构

```
index.html            页面结构（含 PWA / iOS 元标签）
styles.css            样式（含手机宽度与安全区适配）
js/engine.js          数据引擎：直接请求 Binance，计算指标与统计（移植自 sol-trading-radar-api）
app.js                页面渲染与交互
signals.js            交易信号引擎（本机保存记录）
tech.js               技术分析页渲染
whales.js             巨鲸与聪明钱面板（浏览器端，密钥保存在本机）
sw.js                 Service Worker：缓存页面外壳，实现离线打开
manifest.webmanifest  应用清单（名称、图标、全屏显示）
icons/                应用图标
```

## 部署到 GitHub Pages（免费，提供 HTTPS 地址）

iOS 安装 PWA 和注册 Service Worker 都需要 HTTPS，所以需要托管到一个 HTTPS 地址。

1. 在 GitHub 新建一个仓库，例如 `sol-radar`（可以设为 Public 或 Private，Private 需要 Pages 付费计划）。
2. 把本文件夹的所有文件上传到仓库根目录（或用 git 推送）。
3. 进入仓库 **Settings → Pages**，Source 选择 **Deploy from a branch**，分支选 `main`，目录选 `/ (root)`，保存。
4. 等待 1–2 分钟，地址为 `https://<用户名>.github.io/sol-radar/`。

## 安装到 iPhone 主屏幕

1. 用 **Safari** 打开上面的 HTTPS 地址（必须是 Safari，其他浏览器不能添加到主屏幕）。
2. 等页面出现数据后，点底部的 **分享** 按钮 → **添加到主屏幕**。
3. 从主屏幕打开，即为全屏应用。

要求 iOS 16.4 及以上。

## 使用注意

- **后台会暂停**：切到其他 App 后，行情连接会断开，回到前台时自动重连并补齐数据。手机在后台时不会计算，也不会提醒。
- **网络要求**：需要能访问 `www.binance.com`。`fapi.binance.com` 在部分地区返回 451，程序会自动使用 `www.binance.com` 的同名接口。
- **首次打开较慢**：启动时需要补齐最近 2 小时成交并加载 K 线，约 20–30 秒后信号和指标才完整。
- **离线**：没有网络时只能打开页面外壳，行情会显示断开状态。
- **数据保存**：信号记录和巨鲸密钥保存在本机浏览器（localStorage）。换设备或清除网站数据后会丢失。
- **仅供参考**：页面内容不构成投资建议。

## 更新版本

修改文件后，在 `sw.js` 中修改 `CACHE` 名称（例如 `radar-pwa-20270101a`），并在 `index.html` 中更新 `?v=` 参数，以确保手机端取得新版本。

## 与服务器版的区别

| 项目 | 服务器版（sol-trading-radar-api） | 手机本地版（本目录） |
| --- | --- | --- |
| 数据请求 | 服务器统一请求，页面通过 SSE 接收 | 每台手机直接请求 Binance |
| 计算位置 | 服务器 | 手机浏览器 |
| 需要服务器 | 是 | 否，只需 HTTPS 静态托管 |
| 后台提醒 | 可用服务器推送（尚未实现） | 不支持 |
| TraderSpy 密钥 | 服务器保存，所有访问者共用 | 每台手机单独保存 |


## 发布新版本

1. `app.js` 里的 `APP_VERSION` 改成新版本号。
2. `sw.js` 里的 `CACHE` 改成同一个版本号（例如 `radar-pwa-<版本>`）。
3. `version.json` 里的 `version` 改成同一个版本号。
4. 提交并推送到 `main`，GitHub Pages 发布后，应用里的"检查更新"就能看到新版本。

应用的"设置 → 版本更新"只替换程序文件，不会删除密钥、设置和本机记录。

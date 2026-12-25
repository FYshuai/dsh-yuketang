# dsh-yuketang · 长江雨课堂作业助手（DSH 插件）

用**网页接口**（不是小程序 UI 自动化）操作长江雨课堂：微信扫码登录 → 列出课程 → 检查未完成作业 → 拉题（自动还原加密字体）→ 生成答案 → 默认演练、确认后提交。

> 只在你自己学校的账号上操作；默认 `dryRun: true`，不会自动交卷。

## 安装（DSH）

**方式一：插件市场一键安装（推荐）** —— 打开 DSH → 设置 → 插件 → 插件市场 / 发现（Discover），搜索 `dsh-yuketang` 后点安装。

**方式二：让 DSH 助手从 npm 安装**

```
plugin_manager action=install_bundle target=dsh-yuketang
```

**方式三：本地目录或 tgz（开发用）**

```powershell
# 在 DSH 里执行（<路径> = 本仓库克隆目录，或 npm pack 生成的 .tgz）
plugin_manager action=install_bundle target=<路径>
```

或在 profile 的 `cordis.patch.yml` 里加插件行（本包自带 `cordis.patch.yml`，install_bundle 会自动合并）：

```yaml
- insert:
    - id: dsh-yuketang
      name: dsh-yuketang
      config:
        dryRun: true      # 默认演练；确认要真提交时在 ykt_submit 里传 dryRun=false
        delayMs: 1500     # 每个作业之间的间隔，避免触发风控
```

## 提供的工具（agent 可直接调用）

| 工具 | 作用 |
|---|---|
| `ykt_login` | `action=status/qr/poll/logout`。`qr` 生成微信扫码二维码图片，扫后 `poll` 拿到会话 |
| `ykt_courses` | 列出课程（classroomId、课程名、教师、学校、学期）；默认只列**本学期**，`allTerms: true` 看全部 |
| `ykt_pending` | 某门课所有作业/考试的完成情况：总题数 / 已作答 / 待做 / 截止时间 |
| `ykt_fetch_exercise` | 拉一份作业的题干、选项、题型、分值、我的作答状态；自动解密字体 |
| `ykt_save_answers` | 把答案写盘（不提交），`{题号: "A"}` 或 `{题号: ["A","C"]}` |
| `ykt_submit` | 提交（整卷批量，一个请求）。默认 dryRun 只校验 |
| `ykt_verify` | 提交后复核作答状态 |
| `ykt_watch` | 网课：`action=videos` 列某门课视频进度；`action=watchOne` 刷一个视频（`classroomId`+`leafId`）；`action=watchAll` 一键刷完未看的（不传 `classroomId` = 当前学期全部课程，`allTerms: true` 含往期） |

### 学期识别

课程列表每门课带 `term` 编码（`202601` = 2026 秋，`202502` = 2026 春），`lib/term.js` 按**当前日期**推算本学期：

| 月份 | 判定的学期 | 编码 |
|---|---|---|
| 8–12 月 | 当年秋季 | `Y*100+1` |
| 1 月 | 上一年秋季（期末还在秋学期） | `(Y-1)*100+1` |
| 2–7 月 | 当年春季（学年第二学期） | `(Y-1)*100+2` |

`annotateCourses(list)` 给每门课加 `termLabel`（如「2026秋」）和 `isCurrent`；`ykt_courses`、面板课程选择器、「查询全部课程」「一键自动完成」「一键刷完全部课程」默认都只处理 `isCurrent` 的课，界面上勾「含往期」或在工具里传 `allTerms: true` 才带上往期学期。若列表里没有按日期算出的学期（开学前课表未出），会退回编码最接近的学期并把 `fallback` 标出来，界面显示黄色提示。

## 快速流程

1. `ykt_login action=qr` → 二维码图片出现在返回里/写到 `C:\Users\<你>\.dsh\plugin-data\dsh-yuketang\login-qr.png`
2. 手机微信扫码并确认 → `ykt_login action=poll`（返回"登录成功"）
3. `ykt_courses` → 拿到 classroomId
4. `ykt_pending classroomId=...` → 看哪份作业还差几题
5. `ykt_fetch_exercise classroomId=... leafId=...` → 题目文本（交给模型做）
6. `ykt_save_answers ... answers={...}` → `ykt_submit ... dryRun=false` → `ykt_verify`

## 自动巡检（可选）

如果想让 DSH 每天自动查一遍未完成作业，用排程：

```
schedule_create title="雨课堂巡检" target=this_session
  rrule: DTSTART;TZID=Asia/Shanghai:20260101T200000\nRRULE:FREQ=DAILY
  prompt: "用 ykt_pending 检查各门课未完成的作业，按 ykt_fetch_exercise 拉题并作答，先 dryRun 给我看。"
```

## 可视化操控面板

打开 DSH 设置页 → 左侧「雨课堂」一节。面板里可以：

- 看登录态/账号，点「刷新状态」「刷新课程」「扫码登录」「轮询扫码」；
- 选课程 → 「检查未完成作业」→ 看到每份作业的 `已做/总数`、待做题数、截止时间；
- 点某份作业的「拉题」→ 题目、选项、答案输入框；
- 「保存答案」→「演练提交」（只校验）→「真提交」（会弹确认框）；
- 顶部四个页签：**作业 / 网课 / 设置 / 日志**（只显示当前页签的内容，右上角主题按钮可切换角色配色）；
- 「网课」页签：选课程 → 「查视频进度」→ 勾「一键刷完本课」或「一键刷完全部课程」，面板显示总进度条、当前视频与每个视频的状态（已看完 / 待看 + 「刷这个」）；
- 「日志」页签实时显示每一步（登录、检查、拉题、提交、报错、刷课），每 2 秒自动刷新。

面板走宿主路由：`GET /dsh-yuketang/state`、`POST /dsh-yuketang/action`、`GET /dsh-yuketang/qr`、`GET /dsh-yuketang/update`、`POST /dsh-yuketang/native-update`。
改完 `client.js` 后在浏览器刷新一次页面即可看到新面板（宿主半边改动需在插件管理里关/开一次插件）。

## 自助更新

面板标题栏会显示版本与更新状态，两条通道自动选择：

1. 装了 dshmarket 且它的更新 API 可用：走 dshmarket 的公开更新 API（`/dsh-market/api/v1/updates`），面板轮询 `/operations` 显示进度与错误码；
2. 没装 dshmarket / 它的 API 没注册：面板直接调本插件自己的 `POST /dsh-yuketang/native-update`，宿主用 DSH 自带的 `pluginManager.updateBundle` 完成更新——和「插件管理」里升级是同一套 pnpm + HMR 流程，不需要额外的市场插件。

- 「v0.2.2 · 已是最新」——没有新版；
- 「v0.2.2 → v0.2.3 [更新]」——点一下就交给 dshmarket 安装，面板轮询 `/operations` 显示进度；
- 「已更新到 v0.2.3 · 请重启 DSH 生效」——桌面端不自动重启，需要你手动重开 DSH；
- 失败会显示稳定错误码（如 `RELEASE_TOO_FRESH`、`VERSION_UNCHANGED`、`OPERATION_BUSY`），前两种出现 [强制更新] 按钮；
- 本地 `link:` 开发安装显示「本地链接开发版（git pull 更新）」，不给更新按钮（dshmarket 本身就不更新链接安装）；
- 没装 dshmarket 时：先问 `pluginManager.listVersions` 取可用版本，有新版给 [更新] 按钮；更新后轮询 `/dsh-yuketang/update?npm=1` 直到版本号变化（插件被换掉期间路由会短暂 404/401，轮询能跨过去）。

要在别的机器上装：`plugin_manager action=install_bundle target=dsh-yuketang`（已发布到 npm 的前提下）。

## 刷网课（ykt_watch）

`lib/watch.js` 走与网页播放器一致的心跳链路，不下载视频、不占带宽，一个 14 分钟的视频几秒内写完：

1. `ykt_watch action=videos classroomId=...` — 列出每节视频的 `done/rate/length`；
2. `ykt_watch action=watchAll classroomId=...`（不传就是全部课程）— 串行刷完所有未看完的视频；
3. `ykt_watch action=watchOne classroomId=... leafId=...` — 单独刷一个。

- 同一时间只允许一个刷课任务（并发调用返回 409/「已经有一次刷课在跑」）；
- 心跳按 5 秒一个点铺完整个时长，再等接口把进度写成 100%（`waitDone` 最多等 90 秒）；
- 面板「网课」页签里同样有一键按钮（会弹确认框）。

## 目录

- `index.js` — 插件入口，注册 8 个工具
- `client.js` — 设置页里的可视化操控面板（React，挂 `settings.section`）
- `lib/http.js` — CookieJar（按域保存）+ 带超时的 fetch，主机白名单（只允许雨课堂/微信域名）
- `lib/api.js` — 接口封装与题型简化
- `lib/service.js` — 业务流：登录、课程、作业扫描、拉题、批量提交、复核
- `lib/ttf.js` — 纯 JS TrueType 解析 + 扫描线栅格化 + IoU
- `lib/font.js` — 加密字体还原（把私用区码点对回 GB2312 字形）
- `lib/actions.js` — 面板/工具共用的答案读写与提交逻辑
- `lib/panel.js` — 面板的 HTTP 路由（state / action / qr）
- `lib/watch.js` — 网课心跳刷课（videosOf / watchOne / watchAll）
- `lib/log.js` — 操作过程日志（内存环形 + 落盘）

## 数据位置

`~/.dsh/plugin-data/dsh-yuketang/`
- `cookies.json`（权限 600）、`account.json`、`courses.json`、`chapter-<id>.json`
- `login-qr.png`（二维码，2 分钟内有效）
- `answers-<classroomId>-<leafId>.json`（题目 + 答案）
- `pending-<classroomId>.json`（最近一次作业检查结果）
- `panel-log.json`（操作过程日志，最多 300 条）
- `glyph-map.json`、`font-maps.json`（字体比对缓存）

## 已知限制

- 加密字体还原基于字形位图比对（IoU），形近字可能认错，答案前**先看题干是否通顺**；`fontError` 非空说明没还原。
- 填空/主观题没有选项，接口可能不接受自动提交（`ykt_fetch_exercise` 会标出 `unsupported` 题号）。
- 连续快速提交会被风控（429），`delayMs` 别调太小；保留默认 1.5 秒以上。
- 仅作自用学习辅助，提交前自己过一遍。

## 许可

MIT，见 `LICENSE`。

## 声明

本项目仅供学习与个人账号使用，不代写、不售卖答案；默认 `dryRun: true` 只做演练。使用前请遵守你所在学校和课程的规定，因使用本项目产生的一切后果由使用者自负。

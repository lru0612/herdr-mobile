# Herdr Mobile

在电脑和手机浏览器打开同一网址，查看 Herdr 的项目、空间和终端，继续 pi 或 Antigravity CLI（AGY）对话。支持历史搜索、图文消息、任务进度、分支、回退、文件预览、会话整理和 Web Push。可添加到主屏幕，无需安装手机原生应用。

**这是个人服务器的远程控制界面。** 配对设备能查看会话、输入终端命令，权限相当于运行服务的系统用户。每位使用者应在自己的 Linux 账号下独立部署。不要共享实例、把后端直接暴露到公网或将配对码发给别人。

## 先选安装方式

[Herdr 安装、SSH 连接、项目配置和自检](docs/herdr-setup.md) · [可选：自定义桌面侧边栏](desktop/README.md)

- **只使用手机终端**：Linux 服务器安装官方 [herdr-core](https://github.com/herdrdev/herdr-core) 即可提供终端能力。`hc` 是它的命令行入口，不是另一个依赖。不需要安装 `herdr` TUI 或桌面插件。
- **还要同步空间、在手机新建或恢复对话**：在电脑安装官方 [Herdr Desktop（herdr-app）](https://github.com/herdrdev/herdr-app)，连接同一台服务器并创建项目空间，再配置手机项目清单。原版桌面不会自动生成这份清单。
- **还要在电脑侧边栏同步会话文件夹和排序**：这是自定义 `pi-projects` 功能，非官方默认功能。本仓库只含适配代码，不附完整侧边栏。常规安装不需要它。

## 前提

| 依赖 | 用途 |
|---|---|
| Linux、Node.js 22.18+、npm | 服务直接执行 `.ts` 源码，使用 `node:sqlite` 和 Unix socket。建议使用最新补丁版 Node 22，开发验证版本为 22.23.1。 |
| Herdr 的 `hc` 和 herdr-core | 必需，仓库不包含 Herdr。需要同一用户下可用的 `hc connect`（generation 1）、终端和文档 API、`hc attach --observe`。已验证版本为 0.1.23。不要安装同名的其他程序。 |
| Herdr 桌面端 | 读取 `herdr-app` 文档显示空间、标签页；新建或恢复对话要求桌面已有指向项目绝对路径的空间。独立服务器终端不依赖这些空间。 |
| pi 和本仓库的 bridge | 仅 pi 功能需要。使用与 `@earendil-works/pi-coding-agent` 兼容的 pi（开发验证版本 1.10.0）。模型和账号由用户自行配置。 |
| AGY | 仅 AGY 功能需要。适配 CLI 1.5.14，依赖本机 `~/.gemini/antigravity-cli` 记录、Linux `/proc/locks` 和终端界面。图片发送还需 `/dev/shm`，回看使用 `/proc/self/fd`。升级 CLI 后先在测试会话复核。 |
| 可信 HTTPS 入口 | 手机远程访问需要，配对使用 Secure Cookie。代理需支持 SSE、禁用响应缓冲、允许至少 2 MiB 请求体。systemd、nginx 均可替换。 |

无需额外的数据库服务或特定云平台。原生 Windows、macOS 服务端和与终端隔离的容器环境未验证。AGY 的锁和文件必须在同一主机和进程命名空间内可见。

## 快速启动

下列命令在服务器仓库根目录执行。先检查 `hc` 确实来自 Herdr，并已连接目标 herdr-core。

```sh
node --version
hc --version
node bin/check-herdr.mjs
npm ci
npm --prefix web ci
npm run build
npm test
# 使用 pi 时执行；只会安装到当前账号的 pi 扩展目录
bin/install-bridge.sh
npm start
```

在另一个终端检查 `curl -fsS http://127.0.0.1:8787/healthz`。`hc: true` 表示请求和事件通道都已连接。`bridges: 0` 表示还没有启用扩展的交互式 pi 连接，并非服务启动失败。已有 pi 请等空闲且没有草稿后手动 `/reload` 一次，或新开会话。AGY 不加载 pi 扩展。

本地试用可用 SSH 转发到电脑的 `localhost`，正式手机访问见下方 HTTPS 配置。不要同时启动多个指向同一个状态目录的服务实例。

## 让项目显示在手机上

项目列表不自动扫描整个主目录。如果已有桌面同步，不要手动替换列表。先执行 `node bin/check-herdr.mjs`。仅当输出 `source=none` 时，才用下面的命令创建清单。把路径改成已有项目**在服务器上的目录**。第二个参数为桌面上的 Herdr 机器名（示例 `box`），仅用本机时传空字符串 `""`。

```sh
node --input-type=module - "$HOME/projects/demo" box <<'JS'
import fs from 'node:fs';
import path from 'node:path';
import { STATE_DIR } from './server/config.ts';
const dir = fs.realpathSync(process.argv[2]);
if (!fs.statSync(dir).isDirectory()) throw new Error('Expected a project directory');
const projects = [{ key: `${process.argv[3] ?? ''}:${dir}`, path: dir, name: path.basename(dir) }];
fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(STATE_DIR, 'org.json'), JSON.stringify({ version: 1, projects }), { flag: 'wx', mode: 0o600 });
JS
```

示例不会覆盖已有文件。再次运行 `node bin/check-herdr.mjs "$HOME/projects/demo"`。`project=true` 表示项目已登记，`space=true` 表示桌面空间目录也匹配。服务优先读取 herdr-core 的 `pi.org` 文档；不存在时才读取 `org.json`，首次整理会初始化共享文档。连接已有桌面 mod 的机器需要沿用原项目 key。双向同步见 [桌面接入说明](desktop/README.md)。

## 手机访问和部署

1. 在受访问控制的 HTTPS 域名上配置反向代理，可参考 [nginx 示例](deploy/nginx.conf.example)。服务默认只监听 `127.0.0.1:8787`。不要关闭代理认证或直接转发其他未受保护的服务。
2. 在服务进程环境中设 `HERDR_MOBILE_PUBLIC_HOSTS=mobile.example.com`，替换为实际域名，不带协议、端口、路径。保留客户端 Host。使用示例配置时打开 `https://mobile.example.com/herdr-mobile/`，末尾包含 `/`。
3. 在服务器的仓库目录执行 `node bin/pair.mjs`，在自己的手机输入一次性配对码（5 分钟有效）。iPhone 使用推送时先把网站添加到主屏幕，从主屏幕打开并配对，再到「设置」开启通知。
4. 可选：[systemd 用户服务示例](deploy/herdr-mobile.service) 假设仓库位于 `~/herdr-mobile`。按实际目录和 `command -v node` 的绝对路径调整后放入 `~/.config/systemd/user/`。将环境变量写入 `~/.config/herdr-mobile/env`，执行 `systemctl --user daemon-reload` 和 `systemctl --user enable --now herdr-mobile.service`。请先退出手动启动的实例。使用 nvm 时尤其要核对 Node 和 hc 的路径。

| 可选环境变量 | 说明 |
|---|---|
| `HERDR_MOBILE_HC` | `hc` 绝对路径，默认先找 `~/.local/bin/hc`，否则从 PATH 找。 |
| `HERDR_MOBILE_AGY_BIN` | 读取模型列表使用的 AGY 可执行文件绝对路径。默认优先 `~/.local/bin/agy`，否则从 PATH 查找。服务账号需能运行 `agy models`，并使用与目标终端一致的账号和 CLI。 |
| `HERDR_MOBILE_PORT` | 后端端口，默认 `8787`；修改后同步调整代理。 |
| `HERDR_MOBILE_PUBLIC_HOSTS` | 代理使用的域名，多个用逗号分隔，默认只接受本机。 |
| `PI_CODING_AGENT_DIR` | 默认 `~/.pi/agent`。服务、pi 和安装脚本须使用一致的目录。 |
| `HERDR_MOBILE_STATE_DIR` | 默认位于 pi 数据目录下的 `herdr-mobile/`。服务、配对命令、组织命令和扩展必须一致。 |
| `HERDR_MOBILE_SOCK` | bridge socket，默认在状态目录内。路径过长时可指定较短的私有路径。 |
| `HERDR_MOBILE_NO_PROXY` | 手机启动 pi 时额外绕过代理的主机名，默认空。 |
| `HERDR_MOBILE_VAPID_SUBJECT` | 启用 Web Push 时设置为自己的 `mailto:` 联系地址或 HTTPS 地址。推送需允许出站网络。 |

`npm start` 不读取 systemd 环境文件。用命令行运行配对、安装或同步脚本时，请在该终端导出相同的非默认路径变量。

## 电脑网页与文件预览

- 不同浏览器各自配对，共用服务器上的目录和会话。宽度从 1024 CSS 像素起显示常驻侧栏、中间聊天和按需打开的右侧预览。拖侧栏右边框可调宽度，双击恢复默认，宽度按浏览器记住。草稿、折叠状态和完成确认保留在各自浏览器。使用网页不需要额外安装原生桌面双向同步改动。
- 手机和电脑的 Agents「完成」组默认按本轮完成时间倒序，最近完成的排在最上面。点标题只查看，点勾才移到空闲。时钟按钮仍按最近活动排序。
- 每轮按状态、耗时和调用数概括执行过程，改过的文件带增删行数。展开后按说明分段，点操作摘要看具体调用，再点单行看参数、输出与红绿改动。宽表可左右滚动，表内指标不拆行。
- 点击已保存回复中的本地链接、行内代码文件名或独立路径，例如 `[查看报告](docs/report.html)`。桌面可并排查看或放大，手机全屏查看。Markdown 和静态 HTML 支持预览/源码切换，HTML 脚本和外部资源默认禁用。常用源码、JSON、CSV 等按文本显示。
- 点已保存回复中的文件可跨项目预览，支持绝对路径、`file:///` 和相对路径。自动显示图片仍限项目内，其他本地图片可点开。仅接受原回复位置，不提供任意路径读取。拒绝隐藏路径、软链接、常见凭据文件名及系统特殊路径。UTF-8 文本最大 1 MiB，PNG、JPEG、GIF、WebP 最大 8 MiB。
- 在 pi 聊天框输入 `/` 查看命令。点选、`Tab` 或 `Enter` 补全，`Esc` 关闭；点发送或按 `⌘Enter` / `Ctrl+Enter` 执行。`/compact` 可附加压缩说明，收到成功回执才算完成。支持 `/reload`、`/name`、`/thinking`、`/session` 和当前 pi 提供的扩展、技能及模板命令。`/model` 打开模型选择器，AGY 聊天框也可用。已有 pi 请在空闲且无草稿时自行 `/reload` 一次以加载新 bridge。

## 使用和迁移注意事项

- 主菜单「终端」打开本设备的独立登录 shell，返回不结束进程。聊天页的终端按钮则直接进入对应会话。命令发送后自动回车。
- pi 的模型切换、图片、队列、分支和回退需要兼容的 bridge。AGY 单发图片会附上「请看图。」。AGY 回退会永久截断之后的记录，请按需先分支。
- 在提问或回复下方点时间，再点「从这里分支」。pi 和 AGY 都会创建独立会话，放在原会话同一文件夹的正上方；手机保留当前对话、草稿和阅读位置。点成功提示或列表里的分支才会打开它。从提问分支会把该提问放入新会话草稿。AGY 需要对应项目空间，会在新终端核对原生重复打开提示后执行 `/fork`，不在原终端切换。分支仍共用项目文件。新终端在分支完成前出错时，服务会关闭它，原会话不变，可以直接重试。只有新分支已经建立但还未确认时，才会提示检查新终端，这时请避免重复创建。
- 在桌面创建的 AGY 分支里，也可以从手机可见的提问回退或再次分支。若终端未完整显示回填的提问或草稿已变化，手机会保留终端内容并提示处理，避免清错或混发。
- 点模型名或「选择模型」打开面板。AGY 正在回复时可先输入搜索词，空闲后会自动加载列表。点选其他模型并确认成功后，网页会短暂显示服务商和模型 ID。选择会在当前会话调用 AGY 原生 `/model`，AGY 会记住选择，可能影响之后新开的会话。手机草稿保留；终端有草稿、附件、对话框或无法核对目标选项时请先查看终端。
- AGY 的多题答题卡在第二题起支持「上一题」，可查看和修改选项、自填内容，最后点「提交回答」。历史答题记录只读。
- AGY 回复中默认「排队」。选择「插话」可发送单行文字或图片，使用原生 `Alt+M` 请求尽快处理，并不会强制中断当前模型请求。已有排队消息时请先处理或改用排队；若预览截断或状态改变，手机不强按快捷键。结果未确认时先检查终端，避免重复发送。
- 更换机器时重新安装依赖、配置自己的项目路径和 CLI、安装 bridge 并重新配对。请勿复制他人的会话、账号、密钥、设备授权或待发队列。更新前确认队列为空，再重启手机服务，不需要重启 herdr-core。
- 依赖锁文件使用 npm 官方源。`npm run build` 做服务端类型检查、前端类型检查和生产构建。静态资源在 `web/dist/`。测试使用模拟数据，不需要真实模型账号。

## 目录与许可

`server/` 是 Node 后端，`web/` 是 React PWA，`bridge/` 是 pi 扩展，`org-core/` 是组织数据操作，`desktop/` 是可选桌面适配，`test/` 包含隔离测试。自托管字体的 OFL 和第三方声明位于 `web/public/`。Herdr、pi 和 AGY 需单独获取并遵守各自的许可。

# Herdr 从零配置

**服务器安装官方 herdr-core 就有 `hc`，没有私有补丁。** 需要跨设备空间时，电脑装官方 `herdr-app`。先让手机终端工作，再接空间和聊天。自定义 `pi-projects` 侧边栏最后再考虑。

## 哪些是官方的？

| 名称 | 装在哪里 | 来源和用途 |
|---|---|---|
| [herdr-core](https://github.com/herdrdev/herdr-core) 和 `hc` | Linux 服务器，运行会话的普通用户 | 官方终端服务和命令行。同一份程序；官方安装器通常建立 `hc → herdr-core` 软链接。 |
| [Herdr Desktop / herdr-app](https://github.com/herdrdev/herdr-app) | 操作者的电脑 | 官方图形界面。通过 SSH 连接服务器，管理空间、标签页和窗格。无图形界面的服务器不用装它。 |
| [herdr](https://github.com/herdrdev/herdr) | 不需要 | 另一个终端界面。只装 `brew install herdr` 不能代替上面两项。 |
| Herdr Mobile、pi bridge | Linux 服务器 | 本仓库的服务和 `bin/install-bridge.sh`。bridge 只用于 pi，AGY 不加载它。 |
| `pi-projects`、`orgMirror`、`orgServer` | 可选，电脑 | 自定义侧边栏及同步设置。官方桌面没有这些选项。仓库仅含[适配代码](../desktop/README.md)，未包含完整 mod 或个人配置。 |

2026-12-20 核对：开发服务器的 Linux x86_64 `herdr-core` 与[官方 0.1.23 清单](https://releases.herdr.dev/core/0.1.23/manifest.json)指定的包内可执行文件逐字节一致，协议为 generation 1。当天[桌面发布清单](https://releases.herdr.dev/app/latest.json)是 0.1.21，要求 core 至少 0.1.11；这不是手机服务验证过的最低版本。桌面侧按官方 [space.new](https://github.com/herdrdev/herdr-app/blob/v0.1.21/docs/commands.md#spacenew)、[空间文档](https://github.com/herdrdev/herdr-app/blob/v0.1.21/src/mirror_sync.rs)及[终端归位逻辑](https://github.com/herdrdev/herdr-app/blob/v0.1.21/src/window.rs)核对，未在其他人的 Mac 上做全新部署。

## 1. 在 Linux 服务器装 core

用将要运行 pi、AGY 和手机服务的**同一个普通用户**登录。不要用 `sudo` 安装到 root 账号，也不要在别的容器里接管宿主机的 core。先查是否已经安装：

```sh
export PATH="$HOME/.local/bin:$PATH"
command -v hc || command -v herdr-core
```

**已有安装直接跳到检查**。安装器遇到已有二进制会进入更新流程，别为装手机服务而重跑。全新 Linux x86_64 或 ARM64 环境准备 `curl`、`tar` 和 `sha256sum`，下载并审阅[官方脚本](https://releases.herdr.dev/core/install.sh)，然后安装与本项目实测相同的版本：

```sh
installer=$(mktemp)
curl -fsSL https://releases.herdr.dev/core/install.sh -o "$installer"
less "$installer"
HC_VERSION=0.1.23 sh "$installer"
rm -f "$installer"
```

**检查**：如果 `hc` 是其他同名程序，保留它，直接指向官方 `herdr-core`。下面的命令假设默认安装目录；包管理器安装时换成实际路径。`HERDR_MOBILE_HC` 必须是可执行文件，不是目录，也不是 `hc connect` 这样的整条命令。

```sh
export HERDR_MOBILE_HC="$HOME/.local/bin/herdr-core"
"$HERDR_MOBILE_HC" --version          # 示例：hc 0.1.23
"$HERDR_MOBILE_HC" server status
# 只有状态显示未运行时，才执行下一行：
# "$HERDR_MOBILE_HC" server start
"$HERDR_MOBILE_HC" ls --json >/dev/null
```

无需修改 `~/.config/herdr-core/config.toml`、手写 socket 地址或自行设置 `HC_TERMINAL_ID`。如果需要退出 SSH 后继续运行，在 `server status --json` 中检查 `keeps_running_after_logout`。若为 `false`，请管理员根据本机 systemd 策略给该用户启用 linger。不要重启已有 core 来排查手机配置。

## 2. 在服务器启动手机服务

进入已克隆的仓库，准备 Node.js 22.18+ 和 npm。确认在这个终端运行 `node --version` 正常，再执行：

```sh
node bin/check-herdr.mjs
npm ci
npm --prefix web ci
npm run build
# 如果需要 pi，在当前账号已有可用的 pi 和模型配置后安装：
# bin/install-bridge.sh
export HERDR_MOBILE_PUBLIC_HOSTS=mobile.example.com  # 换成实际 HTTPS 域名
npm start
```

在服务器另一个终端检查 `curl -fsS http://127.0.0.1:8787/healthz`。`ok:true` 仅代表 HTTP 服务可访问，还需看到 **`hc:true`**。`bridges:0` 不影响独立终端或 AGY。按 [HTTPS 和配对步骤](../README.md#手机访问和部署)完成代理、配对后，点底栏「终端」即可进入自己的服务器 shell。到此不需要桌面或项目清单。

systemd 不一定继承 SSH 的 PATH。改用用户服务时，在 `~/.config/herdr-mobile/env` 中写入实际配置，**使用绝对路径，不能写 `$HOME`、`~` 或 `export`**：

```ini
HERDR_MOBILE_HC=/home/demo/.local/bin/herdr-core
HERDR_MOBILE_PUBLIC_HOSTS=mobile.example.com
```

配合[服务模板](../deploy/herdr-mobile.service)使用。将 `WorkingDirectory` 改到实际仓库位置，必要时把 `ExecStart` 的 `/usr/bin/env node` 换成 `command -v node` 输出的绝对路径。首次配置前结束手动启动的手机服务；不要让两个进程共用一个 bridge socket。改环境变量后只需在手机队列空闲时重启手机服务。

## 3. 在电脑连接服务器并创建空间

若只看已有历史，可跳到第 4 步。在手机上新建 pi、继续已关闭的 pi / AGY 会话，或查看桌面标签页，需要目标服务器 core 中已有对应的空间。

1. 按[官方桌面安装说明](https://github.com/herdrdev/herdr-app#install)安装。Apple Silicon Mac 可用 `brew install --cask herdr-app` 或下载 [Herdr.dmg](https://releases.herdr.dev/app/Herdr.dmg)。Linux 图形桌面可用[官方安装器](https://releases.herdr.dev/app/install.sh)，需要 Vulkan。桌面的本地 core 不能代替服务器的 core。
2. 在电脑上先确认 `ssh box` 能以第 1 步的用户登录，其中 `box` 是你的 SSH 主机别名。打开 Herdr → **Settings → Machines → Add machine**，选择该主机。也可以在电脑终端用 `hc machine add box --name box`；两种方式选一种即可。`hc machine ls` 确认实际的 Herdr 机器名。详见[官方机器连接说明](https://github.com/herdrdev/herdr-core/blob/v0.1.23/docs/machines.md)。
3. 在服务器进入项目目录执行 `pwd -P`，记下绝对路径，例如 `/srv/demo`。在桌面新建空间，机器选 `box`，文件夹填 `/srv/demo`。也可以在**电脑**上、Herdr 窗口已打开时执行下面的命令。若桌面与服务在同一台 Linux 主机，无需 SSH，省略 `machine` 字段。不要仅给已有空间改同名标题。

```sh
herdr-app do space.new '{"name":"demo","machine":"box","folder":"/srv/demo"}'
herdr-app ls
```

4. 等桌面同步后回到**服务器仓库目录**运行 `node bin/check-herdr.mjs /srv/demo`。此时应看到 `space=true`。如果尚未登记项目，看到 `project=false` 和退出码 2 是正常的。

空间和标签页来自官方 `herdr-app` 文档。手机服务只读取它。手机新建终端时携带 `herdr.space`、`herdr.tab` 标签，由桌面应用接收。不要手工改 core 的状态文件。

## 4. 登记项目，不用自定义侧边栏

`node bin/check-herdr.mjs` 只发 `hello` 和两次 `doc.get`，不写组织数据，也不打印项目名或会话内容。它报告三种来源：

| 输出 | 下一步 |
|---|---|
| `source=none` | 按 [README 的首次初始化命令](../README.md#让项目显示在手机上) 创建 `org.json`。用本例时，把路径设为 `/srv/demo`，机器名设为 `box`。 |
| `source=org.json` | 读取的是状态目录下的 `org.json`。已有清单先备份并保留项目 key；如果是桌面自动推送的，在来源端改。 |
| `source=core document` | `pi.org` 已经生效，即使清单为空也优先于 `org.json`。不要再靠修改 `org.json` 更新。按[组织数据说明](../desktop/README.md)管理整个项目列表。 |

`org.json` 默认位置是服务器的 `~/.pi/agent/herdr-mobile/org.json`。`box:/srv/demo` 是项目 key，`/srv/demo` 是路径，两者不同；同机项目的 key 是 `:/srv/demo`。手机第一次整理项目后会用清单初始化 `pi.org`。**`node bin/org.mjs get` 也会初始化该文档，不能当作只读自检**。

最后再运行：

```sh
node bin/check-herdr.mjs /srv/demo
```

`project=true space=true` 表示项目和空间都匹配。未提供目录时只检查协议和清单读取；提供目录时两项都匹配才返回 0，缺项目或空间返回 2，命令、协议、目录或数据读取失败返回 1。只需要独立终端时，空间和项目计数都可以是 0。

## 5. 接入聊天与排查

- **pi**：先在服务器的 Herdr 终端中确认 `pi` 可以独立运行。执行 `bin/install-bridge.sh` 后新开交互式 pi；普通 SSH 终端没有 `HC_TERMINAL_ID`，bridge 不会启用。若已有 pi，请在空闲且没有草稿时自行 `/reload`。服务与 pi 必须使用同一个状态目录和 socket。`/healthz` 的 `bridges` 应随 bridge 连接增加。
- **AGY**：使用已经在该 Linux 账号下配置好的 `agy` CLI，不安装 pi bridge。先在项目空间里新开 AGY 对话。只有项目路径匹配、记录可读、前台进程和原生会话锁一致时才能在手机输入。没有状态或布局不匹配时使用终端视图，不要手动伪造标签或锁。
- **看到空间但没有项目**：官方桌面管理空间，不负责写 `org.json`。先查第 4 步，不要安装无关的同名 npm 包。
- **能查看但不能新建或继续**：核对空间位于服务器而非电脑本地，检查 `space=true` 和登录 shell 里的 `command -v pi` / `command -v agy`。状态由程序自己报告，core 不按名称猜测。
- **手机能整理，电脑侧边栏不跟随**：这部分需要自定义 `pi-projects` 的双向适配，原版应用没有这个侧边栏。不要把原版空间同步和自定义文件夹同步混为一项。

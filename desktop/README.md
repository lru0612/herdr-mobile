# 可选：与桌面 pi-projects 双向同步

手机端本身可以独立运行。这里提供的是针对已有 Herdr `pi-projects` mod 的接入文件，不是完整的桌面插件。只有在桌面支持 `herdr` 的 `shared`、`setShared`、`exec` 等接口时才可使用。先备份桌面配置和组织数据，在测试环境核实兼容性。

## 先区分空间同步和项目整理

没有安装 `pi-projects` 时请按[官方桌面配置](../docs/herdr-setup.md)操作，不需要创建下面的文件。原版 `herdr-app` 管理空间和标签页；这里的 mod 额外管理项目、会话文件夹、置顶和归档。本目录缺少完整 mod 的 `main.js`、`mod.json` 和界面代码，不能直接作为独立插件安装。

如果已有兼容的 `pi-projects`，配置文件通常是桌面上的 `~/.config/herdr-app/mods/pi-projects/projects.json`，自定义 `HERDR_APP_HOME` 时以该目录为准。把以下字段合并进现有配置，保留其他项目和设置。`box` 必须与桌面 `hc machine ls` 的机器名相同，两个绝对路径都指向**服务器**。本例假设已完成下方双向适配：

```json
{
  "projects": [{"machine": "box", "name": "demo", "path": "/srv/demo"}],
  "orgServer": {"box": "/opt/herdr-mobile/bin/org.mjs"}
}
```

在旧版单向同步 mod 中，`orgMirror: true` 是把项目清单和组织数据写到服务器 `~/.pi/agent/herdr-mobile/org.json` 的开关，要求远端有 Python 3。它不会把手机改动拉回桌面。**不要在已有清单上直接启用镜像**。一旦服务器有 `pi.org`，再更新 `org.json` 就不会改变手机视图。`orgServer` 也只有接入 `OrgRemote` 的 mod 才会识别；不能只改 JSON。

## 数据源

服务器从 herdr-core 文档 `pi.org` 读取项目和组织数据。桌面和手机都提交增量操作，服务器通过 `doc.get` / `doc.set` 版本检查处理并发写入。同一属性以最后一次成功写入为准。

- `node bin/org.mjs get`：获取文档。若尚无文档，此命令会从 `org.json` 创建，**不是纯只读命令**。
- `node bin/org.mjs apply '<op JSON>'`：提交一条操作。格式由 `org-core/org.js` 的 `applyOp()` 定义。过时操作以退出码 2 返回错误和最新文档。
- `node bin/org.mjs projects '<JSON array>'`：**替换完整项目列表**，每个项目包含 `key`、`path`、`name`，可选 `order` 和 `pinned`。不要用单个项目覆盖已有清单。

## 应用到已有 mod

1. 对照原来的 `org.js` 合并 `pi-projects/org.js`，加入 `pi-projects/org-remote.js`。新增 `orgServer` 设置，键为 Herdr 机器名，值为该机器上 `bin/org.mjs` 的绝对路径。远端 `exec` 需要能找到 Node 和 hc。
2. 初始化 `new OrgRemote(servers, { owner, onPart, onError })`，并调用 `org.setOpSync(op => remote.enqueue(op))`。`owner(sid)` 通过项目索引解析机器；`onPart(machine, value)` 用 `org.replaceMachinePart(machine, value.org, owned)` 更新本机负责的会话，再重放 `remote.pending(machine)`，最后刷新视图。
3. 周期调用 `remote.flush().then(() => remote.pull())`，例如每 20 秒一次。项目列表发生变化时用 `remote.sendProjects(machine, projects)` 提交最新的完整列表。对已经 `remote.switched(machine)` 的机器，停止旧的 `org.json` 推送和桌面自动分支归位，避免重复写入。
4. 检查归档操作携带项目 `key`。在桌面执行 `herdr-app check ~/.config/herdr-app/mods/pi-projects` 和 `herdr-app status`。然后用测试项目验证：先在桌面移动会话看手机更新，再在手机移回看桌面下一次轮询同步，最后检查断线恢复时有无重复操作。未完成桌面适配时，不要假定手机整理结果会在原桌面插件里自动显示。

## 恢复会话时不要向运行中的程序输入

如果桌面插件在恢复会话时，会用 `hc send` 把恢复命令（例如 `agy --conversation <ID>` 或 `pi --session <ID>`）输入已有终端，发送前请用 `hc get --json <终端>` 重新核对：只有前台程序是 shell，并且 `status.app` 为空时才输入。否则只聚焦该终端。对一个仍在运行的 AGY 来说，这段文字会被当成提问发给模型；如果这个 AGY 是同一会话的第二个客户端，它还会写入原会话。

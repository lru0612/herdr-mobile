# 可选：与桌面 pi-projects 双向同步

手机端本身可以独立运行。这里提供的是针对已有 Herdr `pi-projects` mod 的接入文件，不是完整的桌面插件。只有在桌面支持 `herdr` 的 `shared`、`setShared`、`exec` 等接口时才可使用。先备份桌面配置和组织数据，在测试环境核实兼容性。

## 数据源

服务器从 herdr-core 文档 `pi.org` 读取项目和组织数据。桌面和手机都提交增量操作，服务器通过 `doc.get` / `doc.set` 版本检查处理并发写入。同一属性以最后一次成功写入为准。

- `node bin/org.mjs get`：获取文档。若尚无文档，此命令会从 `org.json` 创建，**不是纯只读命令**。
- `node bin/org.mjs apply '<op JSON>'`：提交一条操作。格式由 `org-core/org.js` 的 `applyOp()` 定义。过时操作以退出码 2 返回错误和最新文档。
- `node bin/org.mjs projects '<JSON array>'`：**替换完整项目列表**，每个项目包含 `key`、`path`、`name`，可选 `order` 和 `pinned`。不要用单个项目覆盖已有清单。

## 应用到已有 mod

1. 对照原来的 `org.js` 合并 `pi-projects/org.js`，加入 `pi-projects/org-remote.js`。新增 `orgServer` 设置，键为 Herdr 机器名，值为该机器上 `bin/org.mjs` 的绝对路径。远端 `exec` 需要能找到 Node 和 hc。
2. 初始化 `new OrgRemote(servers, { owner, onPart, onError })`，并调用 `org.setOpSync(op => remote.enqueue(op))`。`owner(sid)` 通过项目索引解析机器；`onPart(machine, value)` 用 `org.replaceMachinePart(machine, value.org, owned)` 更新本机负责的会话，再重放 `remote.pending(machine)`，最后刷新视图。
3. 周期调用 `remote.flush().then(() => remote.pull())`，例如每 20 秒一次。项目列表发生变化时用 `remote.sendProjects(machine, projects)` 提交最新的完整列表。对已经 `remote.switched(machine)` 的机器，停止旧的 `org.json` 推送和桌面自动分支归位，避免重复写入。
4. 检查归档操作携带项目 `key`，并测试跨端移动、排序、归档、并发修改和离线恢复。未完成桌面适配时，不要假定手机整理结果会在原桌面插件里自动显示。

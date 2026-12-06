# 发布流程（tmux-weblink）

**版本发布必须通过 GitHub Actions 自动完成，不要手动 `npm publish`。**

## 步骤

1. 更新版本号：`package.json` 与 `package-lock.json` 的 `version` 字段（例如 `2.0.3`）
2. 提交并推送 `main`
3. 打版本 tag 并推送：

   ```bash
   git tag v2.0.3
   git push origin v2.0.3
   ```

4. GitHub Actions 的 `Publish to npm`（`.github/workflows/publish.yml`）自动执行：
   - `npm ci`
   - `npm publish --provenance`（`prepublishOnly` 会自动运行 `npm run build`，无需本地构建）
   - 认证使用仓库 `secrets.NPM_TOKEN`

也可以直接在 GitHub Actions 页面手动 "Run workflow"（`workflow_dispatch`），发布当前 `main` 的版本。

5. **发布成功后直接部署，不需要再向维护者确认**（已授权）：

   ```bash
   npm i -g tmux-weblink@<version>
   systemctl restart tmux-weblink
   ```

   服务由 systemd 的 `tmux-weblink.service` 托管（`KillMode=process`，重启不会杀掉 pi
   子进程）。重启会让正在运行的 bot 断开，刷新页面后在侧栏点 Resume 即可从 session 继续。
   若要避免响应被重启截断，可以把重启放到延时后台任务里（例如 `sleep 20`）。

## 部署红线（别踩）

- **不要给 `tmux-weblink.service` 设 `KillMode=control-group`（或任何杀整个 cgroup 的模式）**。
  终端通道的 tmux server 是 hub 拉起后常驻的进程，落在同一个 cgroup 里；`systemctl restart`
  会把 tmux server 一起杀掉，**用户所有 tmux session 瞬间消失**（2026-12-06 出过事故）。
  保持 `KillMode=process`；需要回收 pi 子进程时，由 hub 自己在 SIGTERM 里调用
  `shutdownBots()`（只杀 bot runtime 的进程组，不碰 tmux）。
- 改 unit 前先用 `cat /sys/fs/cgroup/system.slice/tmux-weblink.service/cgroup.procs` 看清
  cgroup 里到底有哪些进程。

## 注意

- 发版后 npm registry 可能需要 1–3 分钟才对 `npm view` / `npm pack` 可见；此时**不要**重推 tag
  —— 重推只会让流水线因"版本已存在"而失败，实际包已经在上面了
- npm 上版本号不可覆盖：确需修正时只能发新版本
- tag 名必须是 `v<version>` 且与 package.json 版本一致；版本已存在时 `npm publish` 会失败（不允许覆盖）
- 发布前确认 `test.yml`（push main / PR 时自动跑测试与构建）通过
- 本地 `npm publish` 仅限紧急回退场景，正常发布一律走 GitHub Action

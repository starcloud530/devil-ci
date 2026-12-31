# Devil CI

噩梦级难度的对抗式 AI 代码审查 CI。专为 AI 高产代码时代打造，基于 **Codex CLI 只读沙箱**、**四路并行白盒检察官**、**100% 路径覆盖硬校验**、**疑罪从阻独立二审法官** 与 **跨轮次追债机制**，阻断隐藏 Bug、假测试、契约漂移与安全/成本炸弹。

## 核心机制

1. **模拟合入树（`git merge-tree`）**：审查 `base + head` 真实合入后的代码树，提前抓合并语义冲突。
2. **基线锁定规则防作弊**：项目专属规则 `.devilci/rules.md` 强制只从 `base` 分支读取并校验 `rules_sha256`；PR 自己改规则本轮不生效。
3. **四路专职魔鬼并行开审**（按变更文件自动路由，大 PR 自动按模块分片）：
   - `correctness`：逻辑、并发竞态、状态机、异常与重启恢复；
   - `test-audit`：测试打假（专抓 mock 绕过核心逻辑、弱断言、漏负面边界）；
   - `contract-fact`：契约、兼容性与 Fact Audit（PR/文档声明 vs 源码实现）；
   - `security-cost`：越权、跨租户隔离、SSRF/注入、密钥泄漏、无界缓存与成本炸弹。
4. **100% 路径覆盖 & 只读验身**：漏审任意文件、越界改工作区、Schema 损坏均按 Fail-Closed 阻断。
5. **疑罪从阻独立二审**：`P0/P1` 必须由法官提供具体源码反证才允许驳回；`insufficient` 或二审失败一律默认阻断；`nightmare` 模式下高置信度 `P2`（>= 0.75）同样阻断。
6. **无状态跨轮追债**：未结清的阻断项自动编码保存在 PR 评论隐藏块中，下次 push 自动拉回强制逐条核验 `resolved / reopened / regression`。

## 接入任意仓库（支持 `both` / `repo-only` / `devil-only` 三种模式）

1. 在目标仓库 `Settings → Secrets and variables → Actions` 配置 Secret `OPENAI_API_KEY`。
2. （可选）在同一页面的 **Variables** 里添加 `CI_RUN_MODE` 随时切换执行模式（改变量无需改代码，缺省 `both`）：
   - `both`：先跑仓库自己的检查，全绿后再跑 Devil CI（一前一后，省 API 额度）；
   - `repo-only`：仅跑仓库自己的检查，跳过 Devil CI；
   - `devil-only`：仅跑 Devil CI，跳过仓库自己的检查。
3. 在目标仓库的 `.github/workflows/ci.yml` 里把 `devil-review` 接在自己的 `check` Job 之后：

```yaml
jobs:
  check:
    name: "0. 基础门禁"
    if: >-
      github.event_name != 'pull_request'
      || (github.event.pull_request.draft == false && (vars.CI_RUN_MODE || 'both') != 'devil-only')
    runs-on: ubuntu-latest
    steps:
      # 这里放本仓库自己的 lint / typecheck / test / build

  devil-review:
    needs: check
    if: >-
      always()
      && github.event_name == 'pull_request'
      && github.event.pull_request.draft == false
      && github.event.pull_request.head.repo.full_name == github.repository
      && (vars.CI_RUN_MODE || 'both') != 'repo-only'
      && (needs.check.result == 'success' || ((vars.CI_RUN_MODE || 'both') == 'devil-only' && needs.check.result == 'skipped'))
    uses: starcloud530/devil-ci/.github/workflows/devil-review.yml@main
    with:
      mode: nightmare
      rules_path: .devilci/rules.md
    secrets:
      OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
```

4. （可选）在目标仓库 `main` 分支放一份 `.devilci/rules.md`，写明本仓库架构红线与历史踩坑规则。

> 应急逃生：仅在紧急线上故障时，由维护者给 PR 打上 `devil-override` 标签可放行，评论中会保留完整审计记录。

## 本地开发与测试

```bash
npm install
npm run typecheck
npm test
```

## 本机人工审批模式（飞书卡片选通道 + 实时额度看板，免公网 IP）

如果你希望在 GitHub CI 跑完基础测试后，由**你本人在飞书群里看实时额度、点按钮审批选择通道**（反重力 Gemini / 反重力 Claude/GPT / 本机 Codex / 云端 OpenAI 赠金 / 跳过），并在跑完后自动把报告发到飞书群 + 回写 GitHub PR 评论与 Check 状态：

1. 查看当前本机实时额度与默认推荐通道：
   ```bash
   node dist/src/cli.js quota
   ```
2. 给新建的 CI 专用飞书自建应用机器人配置独立 `lark-cli` Profile（在飞书开放平台开启 **事件与回调 → 长连接接收** 并勾选 `card.action.trigger`，再把机器人拉进你的 CI 专用群）：
   ```bash
   lark-cli --profile devil-ci config init
   ```
3. 启动本机飞书长连接审批桥（免公网 IP，仅允许你的 `open_id` 点击生效）：
   ```bash
   node dist/src/cli.js feishu-bridge \
     --profile devil-ci \
     --repos starcloud530/AgentOS \
     --chat-id <你的CI群_oc_xxx> \
     --approver <你的_ou_xxx>
   ```
4. 手动给任意 PR 立刻发一张审批卡片用于联调测试：
   ```bash
   node dist/src/cli.js feishu-send-approval \
     --profile devil-ci \
     --repo starcloud530/AgentOS \
     --pr 171 \
     --chat-id <你的CI群_oc_xxx>
   ```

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

## 引擎内置通用 Check 库（12 项 · 5 关 `fail_fast` 漏斗）

任何仓库都可以通过 `base` 分支锁定的 `.devilci/pipeline.yaml` 一键继承官方 5 关漏斗（每关默认 `fail_fast: true`，越容易不达标的越靠前，前关未过自动跳过后续阶段节省时间与额度）：

```yaml
version: 1
extends: builtin:default
mode: nightmare
rules: .devilci/rules.md
# disable:
#   - code-aesthetics
```

运行 `node dist/src/cli.js checks` 可查看全部内置检查项：

1. **Stage 1 · 基础交付门禁（`fail_fast: true`）**
   - `builtin:repo-commit-hygiene`：**仓库提交规范**（大文件、脏/敏感文件、越界符号链接、合并冲突标记先做 0 Token 确定性快检；再结合 `git log` 核查提交时间线合理性）。
   - `builtin:pr-spec-audit`：**核对 PR 正文**（若有 PR 正文，核查需求实现完整度、代码实现一致性、以及未充分测试时是否给出合理性解释）。
   - `builtin:docs-audit`：**文档审计**（检查 `CHANGELOG`、根目录与子文件夹 `README.md` 及其他阅读性文档是否随 PR 及时同步更新）。
2. **Stage 2 · 核心正确性与协议契约（`fail_fast: true`）**
   - `builtin:bug-resilience-audit`：**代码漏洞审计**（并发竞争、死结/死锁、死循环可能、处理停止/卡死、异常自动恢复；严查高风险常驻定时扫库进程，推荐 **Lazy Recovery 惰性恢复 / Asynchronous Read Repair 异步读修复 / Opportunistic Repair 机会式修复 + Graceful Degradation 优雅降级**；按**阻断校验与容错恢复策略**区分人机边界——面向人输入鼓励 Fail-Fast，自动运行程序与存量读取慎用硬阻断防毒丸连坐，并配齐 5 级恢复/终止矩阵：可重算→异步重建、可重取→延迟重试、有可信旧版→回退旧版本、确认永久丢失→标记缺失隔离推进、涉权限/跨用户/破坏性覆盖→严格阻断）。
   - `builtin:internal-protocol`：**内向协议**（模块与模块内部通讯、调用契约与参数/状态/错误传递是否通畅且符合预期）。
   - `builtin:external-protocol`：**外向协议**（对外提供服务的方式是否合理、字段是否规范无歧义与兼容）。
3. **Stage 3 · 安全与资产红线（`fail_fast: true`）**
   - `builtin:secrets-virtual-assets`：**敏感信息与虚拟资产保护**（0 Token 确定性新增行密钥扫描并脱敏 + AI 审计敏感信息/隐私泄漏与算力/额度/点数/余额/账单防刷防超扣）。
   - `builtin:code-net-security`：**代码安全与网络安全**（注入、越权与多租户隔离、SSRF/XSS/CSRF、不安全传输、CI 权限与暴露面）。
4. **Stage 4 · 性能、第三方与复杂度（`fail_fast: true`，严禁虚空索敌）**
   - `builtin:third-party-perf`：**第三方调用性能与冗余**（重复调用、可并行/批处理/缓存却冗余串行、无超时与重试风暴）。
   - `builtin:io-complexity`：**IO 型代码空间与时间复杂度**（真实极端场景下的全量读入 OOM、N+1 IO、缺流式/分页/背压）。
   - `builtin:compute-complexity`：**计算型代码空间与时间复杂度**（真实极端数据规模下的算法退化与内存爆炸，不对小集合虚空索敌）。
5. **Stage 5 · 工程质感收口（`fail_fast: true`）**
   - `builtin:code-aesthetics`：**代码美学**（>1000 行超大源码文件自动发 **P3 非阻塞警告**；审查语言地道特性与生态惯用法如 Go `interface`/`channel`/`goroutine`、Python `asyncio` `CancelledError`/`Event`/`TaskGroup`；更优架构模式如队列-消费者/发布-订阅/异步/令牌桶限流；反对平铺巨型函数而提倡入口函数串联单一职责阶段函数保持上层类型稳定；反硬编码）。
6. **终审门禁**
   - `builtin:judge`：**独立二审法官**（同时读取源码、PR 正文与 `git log` 提交时间线做白盒反证，疑罪从阻，P3 仅作非阻塞警告）。

## 接入任意仓库（支持 `both` / `feishu-approval` / `repo-only` / `devil-only` 四种模式）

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
     --repos <owner>/<repo> \
     --chat-id <你的CI群_oc_xxx> \
     --approver <你的_ou_xxx>
   ```
4. 手动给任意 PR 立刻发一张审批卡片用于联调测试：
   ```bash
   node dist/src/cli.js feishu-send-approval \
     --profile devil-ci \
     --repo <owner>/<repo> \
     --pr <pr_number> \
     --chat-id <你的CI群_oc_xxx>
   ```

## GitHub App 独立 Bot 身份（原生 Check Run 行内批注 + 确定性合并）

配置 GitHub App 后（免费、支持私有仓、免公网 IP），`devil-ci` 将自动切换为独立 Bot 身份（`app/<your-app>`），解锁：
- **原生 GitHub Check Runs + `Files changed` 行内代码批注**（P0/P1 红框 `failure`、P2 黄框 `warning`、P3 提示 `notice`）；
- **确定性程序 Squash 合并**（严格核验 PR 非草稿、无冲突、全部 Check Run & Status 全绿、且用 `--match-head-commit` / `sha` 原子防竞态，绝不由 AI Agent 执行合并），支持飞书审批卡「⚡ 批准并通过后自动合并」与放行报告卡「✅ 一键 Squash 合并到主干」；
- **多 GitHub 账号零串号**：按安装仓库自动换取 1 小时临时令牌，与本机个人 `gh auth switch` 彻底隔离。

配置环境变量（写入本机 `.env.local`，严禁提交进仓库）：
```bash
DEVIL_CI_GITHUB_APP_ID=<你的_App_ID>
DEVIL_CI_GITHUB_APP_PRIVATE_KEY_PATH=~/.devil-ci/github-app.pem
```
验证安装与令牌换取：
```bash
node dist/src/cli.js github-app-check --repo <owner>/<repo>
```

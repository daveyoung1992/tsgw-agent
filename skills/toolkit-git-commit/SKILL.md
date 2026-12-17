---
name: toolkit-git-commit
description: 定位 Git 仓库、核对暂存区、准备提交说明或按授权分批提交时使用。
license: MIT
compatibility: 需要 Git 和 Pi 的 shell 工具。可选的仓库发现脚本需要 Node.js 22 或更高版本。
---

# Git 提交

## 确定仓库与提交范围

- 优先按用户指令、目标仓库的 `AGENTS.md`、提交校验器和协作规则确定范围、分支及提交格式。用户指定仓库或上下文唯一时直接定位。用 `git -C REPO rev-parse --show-toplevel` 确认根目录，再检查分支、上游、工作区及暂存区。
- 用户仅要求准备说明时，依授权读取差异并给出草稿。明确授权提交且范围已清楚时，完成核对后直接提交。
- 多仓库盘点可在获准目录内运行只读的 [仓库发现脚本](scripts/discover-repos.mjs)。它检查目标目录与直接子目录，支持普通仓库和带 `.git` 文件的 worktree 或子模块，输出具有暂存变更的仓库、分支和文件数。

```bash
node "$skill_dir/scripts/discover-repos.mjs" --json "$project_root"
```

`skill_dir` 取 Pi 提供的本 `SKILL.md` 的绝对父目录，`project_root` 取已确定的扫描根。脚本不会列出只有未暂存改动的仓库，Git 检查失败会以非零状态退出。缺少 Node 时用 Git 逐个核对已知仓库。缺少 Git 时报告阻塞。

## 核验内容与划分批次

```bash
git -C REPO status --short --branch
git -C REPO diff --no-ext-diff --no-textconv
git -C REPO diff --cached --name-only
git -C REPO diff --cached --stat
git -C REPO diff --cached --no-ext-diff --no-textconv
git -C REPO log -5 --oneline
```

- 暂存区决定普通提交的内容。逐批读完整暂存差异，检查历史未提交改动是否属于授权范围、已有暂存作者及预期、相关被忽略的部署依赖和敏感文件。保留不属于本批次的改动，避免使用 `git add .` 或全量取消暂存。既有暂存混有范围外内容时，尊重协作者的索引状态。若无法安全隔离且提交会纳入未授权内容，先解决范围冲突。
- 按逻辑拆分提交。范围内文件用 `git add -- 路径` 明确指定，同一文件内含范围外修改时按仓库约定安全拆分。暂存后逐批复查 `git diff --cached`，检查凭据、生成产物及无关差异，仅报告敏感发现的位置。
- 按本批实际改动运行项目要求的测试、编译或静态检查，并执行 `git diff --cached --check`。提交遵守已有分支规则和 hook。校验失败时查看实际原因，处理后重新验证并核对暂存区。
- 没有项目规定时，可沿用近期历史风格或采用 `type(scope): 简要说明`，例如 `fix(parser): 处理空输入`。必要时在正文写原因、行为影响及相关工作项。用 Pi 的 `write` 将多行说明写入范围内的临时文件，再用 `git -C REPO commit -F MESSAGE_FILE` 原样提交。

## 核对结果

提交后用 `git log -1 --oneline`、`git show --stat HEAD`、`git status --short --branch` 核对提交及剩余改动。多仓库逐个验证和提交，分别报告 hash、主题、验证及剩余状态。推送、合并、改写历史、打标签和发布各自遵守对应授权。

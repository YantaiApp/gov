# 本地过程产物目录（staging）

本文件是 `YantaiApp/gov` 中 `staging/` 目录下**唯一入仓**的说明文件；除本文件外，`staging/` 下全部内容均被受管 `.gitignore` 与本地 `pre-commit` 钩子拦截，不得进入 Git 历史。

## 推荐本地目录骨架

```text
staging/
├── README.md                    # 唯一入仓文件
├── issue-<N>/                   # 按关联 Issue 编号隔离（不补 0，如 issue-42/）
│   ├── notes/                   # 调研笔记、设计草稿、Sub-Agent 交接记录
│   │   └── checkpoint.md        # 滚动检查点（不入仓，每阶段/AC/阻塞立即原地更新）
│   ├── review/                  # 本地独立审查 JSON 与 diff 摘要（如 pr-44-review.json）
│   ├── evidence/                # 原始测试日志、截图、脱敏前验证输出
│   └── tmp/                     # 临时演练配置（如 wrangler-drift-drill.toml）、一次性脚本
└── scratch/                     # 跨 Issue 或建单前的临时调研与草稿
```

## 滚动检查点与中断接力（`checkpoint.md`）

- **写入时机**：不等会话结束，每完成一个子阶段、通过一条 `AC-*` 或遭遇失败止损时立即原地更新 `staging/issue-<N>/notes/checkpoint.md`。
- **必需内容**：绑定的 Issue 编号、角色（如 `code`/`docs`）、分支名、授权范围、Worktree 路径与最新提交 SHA；逐条 `AC-*` 状态（`已完成 / 进行中 / 未开始 / 阻塞`）及验证证据；已排除的失败尝试与未决假设；下一步最小可执行动作。
- **角色边界（防越权）**：仅**实施 Sub-Agent** 在核对范围与授权状态一致后可续跑、推送分支与更新检查点；**主会话**仅能读取检查点调度汇报；**全新独立只读审查 Worktree（`review-pr-<N>`）与 `review` Sub-Agent** 严禁因通用启动规则接续实施任务或修改文件。
- **同机恢复与核验**：实施会话启动发现对应 `checkpoint.md` 时，必须先结合 `git status`、`git diff --stat` 及远端 Issue/PR 状态交叉校准（以实际代码和实测结果为准）；工作区干净且下一步明确时简报后继续，存在半截脏改动时先经用户确认。
- **跨设备兜底**：`staging/` 仅留本机不入仓；关键阶段节点或切换设备前，同步推送短期分支并在 GitHub 关联 Issue 留一条简短进展评论。

## 生命周期与安全红线

- **严禁存放凭据**：不得在 `staging/` 中存放任何私钥、API Key、Token 或明文 Secret（本机凭据统一置于工作区外层 `../.config/` 且排除云同步）。
- **按单清理**：关联 Issue 关闭且脱敏验收证据归档到 GitHub Issue 评论后，应及时删除对应的 `staging/issue-<N>/` 目录。

# 本地过程产物目录（staging）

本文件是 `YantaiApp/gov` 中 `staging/` 目录下**唯一入仓**的说明文件；除本文件外，`staging/` 下全部内容均被受管 `.gitignore` 与本地 `pre-commit` 钩子拦截，不得进入 Git 历史。

## 推荐本地目录骨架

```text
staging/
├── README.md                    # 唯一入仓文件
├── issue-<N>/                   # 按关联 Issue 编号隔离（不补 0，如 issue-42/）
│   ├── notes/                   # 调研笔记、设计草稿、Sub-Agent 交接记录
│   ├── review/                  # 本地独立审查 JSON 与 diff 摘要（如 pr-44-review.json）
│   ├── evidence/                # 原始测试日志、截图、脱敏前验证输出
│   └── tmp/                     # 临时演练配置（如 wrangler-drift-drill.toml）、一次性脚本
└── scratch/                     # 跨 Issue 或建单前的临时调研与草稿
```

## 生命周期与安全红线

- **严禁存放凭据**：不得在 `staging/` 中存放任何私钥、API Key、Token 或明文 Secret（本机凭据统一置于工作区外层 `../.config/` 且排除云同步）。
- **按单清理**：关联 Issue 关闭且脱敏验收证据归档到 GitHub Issue 评论后，应及时删除对应的 `staging/issue-<N>/` 目录。

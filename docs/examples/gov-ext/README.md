# 消费仓受控扩展区示例（`.github/gov-ext/`）

本目录展示消费仓首次 `M0` 接入时生成的受控扩展文件结构，仅作规范对照，不会直接覆盖任何已存在的消费仓文件。

- `labels.json`：声明本仓派生的领域或模块标签（禁止与原生类型、状态或治理保留前缀冲突）。
- `issue-types.json`：声明本仓派生的子类型，每项的 `extends` 必须指向五类原生 Issue Type（`Task`、`Bug`、`Feature`、`Design`、`Spike`）之一。
- `agents.json`：定义任务域到专属 Sub-Agent 的路由映射，未定义项自动回退至 `general-purpose`。
- 消费仓如需自定义本地校验脚本，可放入 `.github/gov-ext/hooks/` 目录（例如 `pre-commit.ts`），由受管钩子自动发现并按序串联执行。

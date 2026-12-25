# 治理共享内核（`packages/core/`）

本模块采用 Node.js 24 原生可擦除 TypeScript 编写，零运行时依赖，且**严禁导入任何 `node:*` 模块**，可在 Node.js 24 与 Cloudflare Workers 两侧直接复用。

## 主要文件

- `brand.ts`：集中导出组织名、短标识、App 标识、检查上下文、规则集名称、受管区块标记与命名正则。
- `naming.ts`：校验治理保留仓库名（`gov`、`.github`）与消费仓命名规则（大驼峰或最多 2 个连字符的小写名称）。
- `policy.ts`：生成 `Yantai main baseline` 与 `Yantai governance required checks` 目标规则集，并评估漂移、冲突与合法加严扩展。
- `ext-schema.ts`：校验 `.github/gov-ext/` 下三类 JSON 配置（严格拒绝重复字段、未知字段与未绑定五类原生 Issue Type 的派生子类型），并提供幂等标签协调逻辑。
- `files.ts`：纯 TypeScript 同步 SHA-256、受管只读区（含自校验头与不含自身的 `MANIFEST.json`）生成、局部受管区块合并以及消费仓受控扩展区首次初始化模板。
- `blueprints.ts`：生成消费仓定稿的 `M0` 治理主里程碑、接入主单与 `M0.x` 补丁里程碑、补丁单（严格对齐 `task.yml` 四段结构）。
- `index.ts`：统一公共导出入口。

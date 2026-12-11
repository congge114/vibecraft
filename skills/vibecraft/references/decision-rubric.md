# VibeCraft 决策标尺与正反例对照

在「太粗暴」和「太复杂」之间做决定时，优先用下表校准尺度。

## 1. 重复逻辑 vs 过度抽象：速查矩阵

| 场景 | 粗暴写法（避免） | 过度框架写法（避免） | VibeCraft 平衡解（推荐） |
| :--- | :--- | :--- | :--- |
| 3 个接口都需要鉴权 + 错误格式化 | 在 3 个路由里各复制 20 行 `try/catch` 与状态码映射 | 造一套 `MiddlewarePipeline` + `ErrorPolicyFactory` + 装饰器元数据系统 | 抽 1 个 15 行纯包装函数 `withApiGuard(handler)` |
| 兼容 OpenAI / Gemini / Anthropic 3 家 API | 写 3 个 90 行函数，各自重复 URL 校验、超时控制、JSON 提取 | 建 `AbstractLLMProvider`、4 个子类、`ProviderRegistry`、`TransportAdapter` | 1 个共享 `requestJsonWithTimeout()` + 1 个 3 键 `PROVIDERS` 映射表描述 URL/Header/Body 差异 |
| 表单字段校验（邮箱、手机号、密码） | 多个组件里各自手写一套略有不同的正则与报错 | 造一套支持 AST 规则链的通用校验 DSL 引擎 | 1 个 `validators.ts` 文件导出 3 个纯函数 + 统一返回值 `{ ok, error }` |
| 只有 1 种文件存储（本地 JSON） | 每次读写都在业务代码里手写 `mkdirSync` + `writeFileSync`（不原子且重复） | 先写 `StoragePort`、`InMemoryStorage`、`JsonFileStorage`、`StorageFactory` | 写 2 个实用函数 `readJsonSafe(path, fallback)` 和 `writeJsonAtomic(path, data)` |

## 2. 抽离函数的 3 条「好抽象」检验

抽离出的新函数/模块必须同时满足至少 2 条，否则应保留内联或重新划界：
1. **语义压缩**：调用处的函数名比原本那段代码更容易一眼看懂意图（如 `normalizeWorkspacePath(uri)` 比 6 行字符串替换更清晰）。
2. **单一真相源（Single Source of Truth）**：以后改这条业务规则时，只需改这 1 个地方，不会漏改其他副本。
3. **无泄漏参数**：调用它不需要传 5 个以上布尔开关（如 `doThing(a, true, false, true, null)` 往往意味着把不该合并的两件事硬塞成了一个函数）。

## 3. 识别「伪复用」（何时宁可重复 4 行也不要强行合并）

**偶发相似（Accidental Duplication）≠ 真正的逻辑重复**：
- 如果两段代码目前长得像（例如「用户注册表单校验」和「管理员邀请表单校验」），但属于不同业务概念、未来会独立演化，**不要**为了省 5 行代码把它们硬绑成一个带 `isAdminMode` 开关的复杂函数。
- 记住原则：**「宁要清晰的少量重复，不要错误的强行抽象」；但「同一业务规则/同类技术基础设施的重复必须封装」**。

## 4. 右侧栏审查输出 JSON 契约

写入 `.vibecraft/reviews.json` 时遵循以下结构：

```json
{
  "turnKey": "turn-3",
  "headline": "一句话白话总结本轮改了什么（20-45字）",
  "summary": "2-4 句通俗解释：为什么做这次改动、核心思路是什么、对项目带来什么效果。",
  "craftVerdict": {
    "status": "good",
    "cohesionScore": 86,
    "restraintScore": 90,
    "cohesionNote": "把路径解析和原子写入抽成了公共工具，没有复制粘贴。",
    "restraintNote": "直接采用轻量函数与映射表，没有引入多余类层次或框架。"
  },
  "changeHighlights": [
    {
      "title": "改动模块或主题",
      "why": "为什么这么改 / 解决了什么问题",
      "files": ["lib/paths.mjs"]
    }
  ],
  "fileNotes": {
    "lib/paths.mjs": "统一解析跨平台数据目录并提供原子 JSON 读写。"
  },
  "findings": [
    {
      "id": "dup-1",
      "axis": "duplication",
      "severity": "medium",
      "title": "3 处接口重复拼接错误响应对象",
      "file": "sidecars/turn-lens/main.mjs",
      "lines": "84-112",
      "explanation": "三处路由都手写了相同的错误码包装，后续调整格式容易漏改。",
      "suggestion": "抽一个 6 行的 jsonError(status, code, message) 辅助函数统一返回。",
      "refactorPrompt": "请把 sidecars/turn-lens/main.mjs 第 84-112 行中重复的错误响应包装抽离为一个简洁的 jsonError 辅助函数，保持现有返回格式不变。"
    }
  ]
}
```

字段约束：
- `craftVerdict.status`：`"good"` | `"watch"` | `"refactor"`
- `cohesionScore` / `restraintScore`：`0`–`100` 整数（`cohesionScore` = 封装复用度，`restraintScore` = 简洁克制度）
- `findings[].axis`：`"duplication"`（粗暴/重复逻辑）| `"overengineering"`（过度设计/乱造框架）| `"readability"`（结构可读性）
- `findings[].severity`：`"high"` | `"medium"` | `"low"`

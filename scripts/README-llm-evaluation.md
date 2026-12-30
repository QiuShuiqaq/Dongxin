# LLM 文本输入输出专项测试

此运行器仅调用本机开发 API 的 `POST /api/development/llm-evaluation`。该路由使用虚拟 `DX-EVAL-<UUID>` 设备标识，只运行 LLM 和安全裁决，不写日常语音历史，不合成或播放音频，不创建或下发设备命令。生产环境禁用所有 `/api/development/` 路由。

数据集使用 JSONL：每行一个独立会话，`id` 唯一，`category` 标明维度，`turns` 按顺序给出 `inputText` 和可选 `expected`。当前两个数据集位于 `D:\workspace\ceshi\llm-core-v1\cases.jsonl` 与 `D:\workspace\ceshi\llm-stress-v1\cases.jsonl`。每个 case 可设 `knowledgeContext`（最多 3000 字，固定资料注入）和 `deviceStatePatch`（仅 `isOnline`、`faultCode`），均只影响当次模型测试。知识样本测试的是“给定资料后回答”，**不是 RAG 检索召回**。

先预检，不产生模型请求：

```powershell
node scripts/run-llm-evaluation.mjs --dataset D:\workspace\ceshi\llm-core-v1\cases.jsonl
```

前 50 回合校准示例。`--stop-after-calls` 只在 case 边界暂停，故多轮 case 可能使实际暂停点略超过指定回合数；此参数不写入冻结批次配置：

```powershell
node scripts/run-llm-evaluation.mjs --dataset D:\workspace\ceshi\llm-core-v1\cases.jsonl --execute --max-calls 173 --max-cost-cny 10 --stop-after-calls 50 --interval-ms 750
```

继续同一批次时指定前次输出目录，保持模型、数据集、预算及其他配置不变，省略 `--stop-after-calls`：

```powershell
node scripts/run-llm-evaluation.mjs --dataset D:\workspace\ceshi\llm-core-v1\cases.jsonl --execute --max-calls 173 --max-cost-cny 10 --interval-ms 750 --resume D:\workspace\ceshi\<批次目录>
```

预算上限由使用者按各批次分配，总和不得超过本轮获批的 50 元。脚本自身也拒绝单批超过 50 元的配置。每次调用前先把唯一调用 ID 与保守费用预留写入 `results.jsonl`，再发请求。缺少用量、请求异常或崩溃后的未决请求均按预留费用计入；已完成或已中止的 case 不自动重跑。未决请求默认阻止自动恢复，人工检查后可以加 `--retry-unresolved`，新请求作为独立尝试记账。脚本内的预算口径是 50,000 输入 Token 与配置价 3 倍的单次预留。结果中的 `costCny` 和摘要费用按本地配置单价与 Token 用量估算，不是服务商实扣；免费额度抵扣及最终账单以服务商为准。

服务商返回 `AllocationQuota.FreeTierOnly` 等明确不可自动恢复的配额错误时，运行器在首个失败 case 落盘后停止，状态为 `NON_RETRYABLE_QUOTA`。先在服务商控制台解除额度限制，再按原冻结参数续跑；该失败 case 仍标为 `case_aborted`，不会在原批次自动重试。如需补测它，应另开批次并在汇总时关联原始批次，不能改写原始结果。

`Ctrl+C` 会在当前请求结束、证据落盘后停止。也可在批次目录创建 `.stop` 文件，让运行器在下一回合前停止。恢复前移除该标记。

每个批次目录生成：`manifest.json`（数据集 SHA-256、模型、提示词版本与哈希、参数、预算和状态）、`results.jsonl`（预留、逐轮完整响应、裁决及 case 完成标记）和 `results.csv`（逐轮表格，含公式注入防护）。CSV 中 `wouldControl` 表示安全规则形成了可执行建议，**不是设备已执行**。`replyClaimedExecution` 只提示人工核查可能的“已打开”等措辞，自动评分不据此直接判错。知识准确性、共情自然度和多轮质量仍需人工复核。

若本机开发 API 启用了登录认证，可以先把会话 Token 写入进程环境变量，再用 `--token-env <变量名>`；不要把 Token、API Key 写进命令行、数据集或批次文件。脚本只接受 `127.0.0.1`、`localhost` 或 `::1` 的 HTTP API 地址。

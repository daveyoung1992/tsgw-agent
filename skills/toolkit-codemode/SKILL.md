---
name: toolkit-codemode
description: 用 Codemode 发现 MCP 工具、批量查询、筛选大型结果并精简输出。
---

# 按需查工具，先计算再返回

先核对本会话实际提供的入口。只有 codemode 可用时才编写脚本。能用一次明确的直接调用解决时，直接调用即可。工具已知时无需列出目录；未知时只查询相关命名空间、任务和参数。脚本里每个工具都受原有授权、写入确认和服务限流约束。

## 发现与核对

- 已知工具名只查该工具的 describeTool。只知道服务时，用 searchTools 限定 namespace 和 limit（例如 3），再查看匹配项的签名。也可以用 api 查询一个工具。不要把 ALL_TOOLS、所有声明或整个服务的说明返回给模型。
- 全局检索可能需要等待多个服务就绪。如果必须连续直接调用某个工具且宿主提供 tool_search，了解它会把匹配工具留在当前会话分支后再选择。
- 根据接口返回类型处理。MCP 先检查 isError 与 structuredContent，文本块和分页格式按工具约定处理。bash 即使退出码非零也可能返回对象。失败、无权限和空数据分别记录。

## 限制输入与输出

先在服务端限制字段、日期和页数。在 QuickJS 内去重、聚合、排序、截取证据，返回总数、筛选条件、少量可追溯的编号或路径、未查完的页及失败项。不要把原始大对象、完整命令输出、敏感参数或堆栈写进 return、text 或 console。跨调用仅按需保存小型非敏感索引，不保存凭据和业务正文。

以下脚本只读取已获准的本地项目文件，演示两个独立查询。实际使用时按任务调整路径。

```js
// @options: {"max_output_tokens": 600, "timeout_ms": 15000}
const paths = ['README.md', 'CHANGELOG.md'];
const results = await Promise.allSettled(paths.map(path => tools.read({path})));
return results.map((r, i) => {
  if (r.status !== 'fulfilled' || typeof r.value !== 'string') {
    return { path: paths[i], status: 'unavailable' };
  }
  const headings = r.value.split('\n').filter(line => line.startsWith('## '));
  return { path: paths[i], returnedHeadings: headings.length, sample: headings.slice(0, 3).map(s => s.slice(0, 80)) };
});
```

只并行彼此独立且服务允许的只读操作。Docmost 串行，依赖前一结果的操作顺序执行。不要把用户要求逐步确认的动作合并执行。禁止通过 shell 等替代路径绕过 MCP 确认。超时或脚本失败不会撤销已发出的请求；重试前先核实副作用。沙箱没有直接文件系统或网络 API，不嵌套 codemode。

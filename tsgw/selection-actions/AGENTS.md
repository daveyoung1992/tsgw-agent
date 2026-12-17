# 选区浮窗

`index.ts` 导出 `useSelectionActions`、`setSelectionAbove`、`setSelectionCopy`、`selectionPosition` 和 `SelectionCopy`。总开关默认关闭。开启后默认优先在上方显示并提供复制，空间不足时换边，两边都放不下时选择空间更大的一侧并限制在可视区域内。复制保留原选区的空白，失败后可重试。引用、Q 快捷键、侧聊和会话接口由宿主管理。

## 宿主接入

- `components/SettingsPanel.tsx` 的 `GeneralSettings` 在总开关开启时显示两个 `ConfigSwitch`。沿用 `hooks/useStoredChoice.ts` 的浏览器存储与跨标签同步，禁用存储时仅在当前页面生效。
- `components/QuoteSelectionPopover.tsx` 的 `QuoteSelectionPopover` 分开保存复制原文与去掉首尾空白的引用文本。克隆选区范围，测量浮窗与可视区域，在滚动、缩放、尺寸或偏好变化时重新定位。选区失效时沿用初始矩形。
- `lib/i18n/messages/` 中的 `en`、`zh-CN`、`zh-TW`、`ko`、`ru` 增加位置、复制开关和失败提示，复用 `i18n.copy` 与 `i18n.copied`。
- `tsgw/AGENTS.md` 登记模块，`docs/agents/side-sessions.md` 说明侧聊可用操作。

升级时复核未修改的 `lib/clipboard.ts`、`lib/quoted-selection.ts`、`hooks/useStoredChoice.ts`、`hooks/useI18n` 和 `SettingsUi` 的接口，以及侧聊表单、焦点、Q、Escape 和滚动监听清理。

## 验证

```sh
node --experimental-strip-types --test tsgw/selection-actions/*.test.mjs components/ChatWindow.quote*.test.mjs lib/clipboard.test.mjs lib/quoted-selection.test.mjs lib/i18n/registry.test.mjs
node_modules/.bin/tsc --noEmit --incremental false
npm run lint
```

浏览器验收需先开启选区浮窗。核对缩进与换行、拒绝剪贴板权限后的重试、窄屏折行、缩放与位置回退。单元测试无法验证系统剪贴板和触屏操作。

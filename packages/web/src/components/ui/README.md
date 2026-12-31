# 本地 UI 组件

本目录的组件改编自 MIT 许可的 [shadcn/ui Base UI registry](https://github.com/shadcn-ui/ui/tree/main/apps/v4/registry/bases/base/ui)，取自 2026-09-17，只保留工作台用到的变体和封装。

- `button.tsx`、`context-menu.tsx`、`dialog.tsx`、`menu.tsx`、`tooltip.tsx` 基于 `@base-ui/react`。
- `input.tsx`、`textarea.tsx` 是加了样式的原生 `<input>` 和 `<textarea>`。

这些文件是工作台源码，不是自动升级的依赖包。仓库没有 `components.json`，不使用 shadcn CLI 生成或覆盖它们。升级 `@base-ui/react` 或采用上游改动时，手工对比上游差异后合入，并重新检查键盘操作、焦点、手机视口和第三方组件的样式。

升级 `@base-ui/react` 时复查应用依赖的以下行为：

- `finalFocus` 的行为取决于传入值的类型：传布尔值时，若关闭时焦点已移到弹层外就不回焦；传函数（即使返回 `true`）或 ref 时不做这项检查，照常回焦；函数返回 `false` 或不返回值时不回焦。`upload-dialog.tsx` 和 `edge-panel.tsx` 因此传函数，自行判断焦点位置。
- `finalFocus` 函数在弹层卸载的清理阶段求值，此时弹层仍在 DOM 中，上传框、侧栏和审阅稿会用 `contains` 判断焦点是否还在弹层内。清空审阅稿后，返回目标是标题栏控件容器，焦点应落到首个可聚焦控件。`terminal-view.tsx` 也依赖这个时机：先挂载撰写框再卸载菜单。
- 若父组件在关闭完成前直接卸载菜单，收不到 `onOpenChangeComplete(false)`（见 `terminal-area.tsx` 的中央会话选择器）。
- Base UI 1.8.0 的非模态 portal 仅在 `focusin.relatedTarget` 非空时恢复侧栏按钮的 Tab 顺序；对话框关闭时该值为 `null`，导致焦点回到侧栏后 Tab 仍跳过其按钮。
- 模态浮层打开时，上游给外部内容加 `aria-hidden="true"`。`file-search.tsx` 同时识别 `inert`，上游若改用其他方式，需要同步修改那里。`terminal-view.tsx` 则按对话框的 `data-open` 判断是否可以移焦，因为抽屉关闭时外部内容仍可能短暂带有 `aria-hidden`。

样式约定见[前端约定](../../../../../docs/design/architecture.md#前端约定)，交互和视觉规则见[界面交互](../../../../../docs/design/interaction.md)。

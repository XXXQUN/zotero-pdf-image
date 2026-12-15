# Zotero 10 适配与验证说明

验证日期：2026-12-15。插件版本：0.1.1。

## 兼容目标与修改

以本机 Windows 64 位 Zotero **10.0.10** 为实机验证目标（BuildID `20261204171240`，Firefox/Gecko 140）。安装清单支持 `9.0` 至 `10.0.*`；未声明 Zotero 11 兼容。

源项目：`XXXQUN/zotero-pdf-image`，起始提交 `54ebf2c`。本地适配尚未上传至上游仓库。

| 文件 | 修改及原因 |
| --- | --- |
| `manifest.json` | 将版本升为 0.1.1，兼容上限改为 `10.0.*`。 |
| `bootstrap.js` / `ImageHistory` | Zotero 10 原生历史项改为带 `id`、`revision`、`action`、`count` 和 `annotations` 的对象。旧插件塞入裸 `Map`，会使后续原生批注编辑访问 `.annotations` 时失败。适配新结构并发送历史变化通知，旧版继续使用 `Map`。 |
| `bootstrap.js` / `ImageToolbar` | 阅读模式会隐藏 PDF 视图。按活动分栏的阅读模式状态禁用图片工具，阻止写入隐藏页面，退出后恢复。 |
| `tests/` | 增加撤销历史与阅读模式回归测试。 |
| `build.py` | 用 Python 标准库生成 XPI；只收录清单、入口脚本和两个图标。 |

原插件 ID、图片数据格式和数据目录均保留。覆盖安装时可继续读取已有数据，无需转换。

## 已完成的验证

`node --check bootstrap.js` 通过。`node --test tests/*.test.cjs` 共 **10 项通过**。同一组测试对原始源码出现 4 项失败，能够复现历史结构和阅读模式问题。

在独立配置目录和空白测试文献库中，通过 Zotero 自身 AddonManager 安装实际交付 XPI，验证：

- XPI 被 Zotero 10.0.10 接受并激活，PDF 工具栏及图片按钮正常出现。
- 本地 PNG 文件批量导入、覆盖层渲染和原生文字批注创建。
- 删除图片后再修改原生文字批注不报错，依次撤销时先还原文字、再恢复图片。
- 图片裁剪、裁剪撤销和同页层级顺序持久化。
- 插件禁用时移除工具栏和覆盖层，再启用后图片和层级恢复。
- PDF 分栏共享图片数据；关闭并重新打开 PDF 后图片和层级顺序保留。
- 在实机阅读器上切换阅读模式状态标记，确认活动栏禁止图片操作、退出后恢复；该检查没有调用需要文档转换的完整阅读模式流程。

测试只使用自动生成的 PDF 和 PNG，没有修改用户的实际文献库。

实机自动化检查共 **20 项通过**，结果保存在 `test-results/zotero-10.0.10.json`。

## 验证边界

- Zotero 9 的旧历史格式通过模拟回归测试，未另行安装 Zotero 9 进行实机测试。
- 系统剪贴板的实际 `Ctrl+V` / `Ctrl+X`、文件选择对话框、加入笔记和各类真实 PDF 尚未逐项人工测试。其调用接口已与本机 Zotero 10.0.10 源码核对，本次未修改这些实现。
- 保留原插件的数据保存方式：图片批注位于 Zotero 数据目录的 `clipboard-image-annotations/` 中；备份或迁移时仍需保留该目录。
- 仍为手动更新版本；清单沿用上游的占位更新地址，没有新增自动更新服务。

## 安装

1. 在正常使用的 Zotero 中打开 **工具 → 插件**。
2. 点击齿轮，选择 **从文件安装插件**，选择 `zotero-pdf-image-v0.1.1-zotero10.xpi`。
3. 如果旧版本已安装，可直接覆盖升级。打开或重新打开 PDF，使用顶部图片按钮。
4. 如果按钮因阅读模式而禁用，先退出阅读模式，再添加图片批注。

## 开发复现

```text
python build.py
node --check bootstrap.js
node --test tests/*.test.cjs
```

测试代码无需安装 npm 依赖。打包后的 XPI 可作为 ZIP 检查，清单必须位于包的根目录。

核对依据包括 Zotero 官方 `zotero-docs/content/dev/zotero_10_for_developers.md`，以及本机 `D:\Zotero\app\omni.ja` 中的 `resource/reader/reader.js`、`chrome/content/zotero/xpcom/reader.js` 和插件加载源码。

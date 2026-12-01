# 客户端开发

编辑 `src/` 中的源码。`src/index.js` 注册 DSH 插件，并按文件中的 `@include` 顺序组装组件和样式。各 JS 文件共享插件工厂的作用域，React 由 DSH 提供。新增文件时，在入口对应的位置加入引用。

- `market/`、`manage/`、`skills/`、`mcp/` 和 `dialogs/` 分别存放市场、管理页、技能、MCP 和弹窗。
- `app/` 管理面板状态，`host/` 对接侧栏和工具调用图标，`chat/` 处理聊天中的插件提及。
- `ui/` 和 `icons/` 存放共用控件与图标。`styles/` 中的 CSS 按入口顺序编入主样式表。

在仓库根目录运行 `npm run build:client` 生成 `client/client.js`。构建要求 `src/` 中的 JS 和 CSS 片段都在入口中引用一次。提交源码时一并提交生成文件，Git 安装和 npm 安装都从这个文件加载客户端。可以用 `npm run check:client` 核对产物，`npm pack` 和 `npm publish` 也会在打包前检查。

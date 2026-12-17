# CAT 构建归档与补传已停用

TSGW 预览版和稳定版使用同一套 Next.js 构建与 npm 打包流程。构建不再接入 Sentry 插件，打包前删除产物中的 source map。旧的 CAT 归档、上传和补传命令已下线。当前流程见 [TSGW npm 发布](../release/README.md#工作流与产物)。

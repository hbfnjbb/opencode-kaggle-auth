# Kaggle 插件（magpie）

把 Kaggle AI Models 额度（$10/天、$100/月）变成 magpie 供应商。
token 只填一次，2 小时过期的代理令牌由插件自动续，不用再管。

## 安装

在 magpie → **Plugins（插件）** 页 → **Add a plugin（添加插件）**，
填入 GitHub 仓库地址 `github:hbfnjbb/opencode-kaggle-auth` 安装；
或命令行：

```powershell
magpie plugin add github:hbfnjbb/opencode-kaggle-auth
```

装好后在插件列表里点 **Kaggle** 的登录入口，在
**Kaggle API token** 输入框里粘贴你的 `KGAT_` token 保存
（token 在 https://www.kaggle.com/settings/api 生成）。
回到模型列表选 `kaggle/claude-sonnet-5` 发条消息验证。

更新：重新添加一次同一仓库地址即可拉取最新版，不用重填 token。

本地文件夹安装也可以：Add a plugin 时选择解压后的文件夹
（原地加载，文件夹别删别移）。

## 模型

- `kaggle/claude-sonnet-5`（主力，难活/编程）
- `kaggle/gemini-3.6-flash`（日常主力）
- `kaggle/gemini-3.5-flash-lite` / `kaggle/gemini-3-flash-preview` /
  `kaggle/gemini-3.1-flash-lite-preview`（批量粗活）
- `kaggle/gpt-5.4-nano` / `kaggle/gpt-oss-120b`（兜底）

本地令牌目前只能调这 7 个（Kaggle 服务端访问组限制）。

## 模型列表更新（手动）

在 magpie 里点 Kaggle 供应商的「重新获取模型」时，插件会把当前那枚
2 小时代理令牌发给 Altare 上的小函数 `kaggle-models`
（https://kaggle-models.go.altare.global），由它探活候选模型名单、
返回这枚令牌真正能调的模型。Altare 上不存任何 token、不铸令牌，
只缓存探活结果（1 小时冷却，冷却内重复刷新直接给缓存）。
Kaggle 以后放开新模型时，手动刷新一次就能看到；接口失败时插件
自动退回内置的 7 个，不影响使用。

## 说明

- 插件跑在 magpie 共用的插件进程里，不另起常驻进程，边际内存≈0
- 一个 Kaggle 账号同时只有一枚活跃代理令牌，别在别处同时铸令牌
- 该额度官方用途是 Kaggle Benchmarks，作日常 API 属超范围使用，风险自担

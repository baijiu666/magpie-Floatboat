# magpie-Floatboat

把 Floatboat 的模型网关接进 magpie。

## 功能

- 使用 Floatboat 账号登录：浏览器登录，也支持粘贴回调链接或 accessToken
- 支持 DeepSeek / Gemini / GPT / Claude
- 积分进度条
- 新手积分自动领取
- token 自动续期

## 安装

```bash
magpie plugin add github:baijiu666/magpie-Floatboat
```

## 使用

作为 magpie 插件加载后，在 provider 列表里选择 Floatboat，按提示登录即可。

## 自检

```bash
node scripts/smoke.mjs
node --test tests/*.test.mjs
```

## License

MIT
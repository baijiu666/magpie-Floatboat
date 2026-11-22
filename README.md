# magpie-Floatboat

把 Floatboat 的模型网关接进 magpie。

## 功能

- 登录：浏览器登录，或从本机已登录的 Floatboat 客户端导入（Windows / macOS / Linux；Windows 已实测，支持多账号）
- 多账号：登录方法导入第一个；宿主「导入账号」一次导入全部
- **批量导入：一个文件一次导入多个账号**（JSON / 回调链接 / sk- key 混排，自动去重、并发 4 路）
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

## 批量导入账号

不用一个个登录：在宿主里点「导入账号」，选中一个账号文件即可。文件里可以混排下面任意形状（一行一条，空行和 `#` / `//` 注释会被跳过）：

```text
# 1) 已经拿到 token 的账号（JSON 数组或 JSONL 都行）
[{"access":"<access_token>","refresh":"<refresh_token>","label":"a@example.com"},
 {"accessToken":"<access_token>","refreshToken":"<refresh_token>","email":"b@example.com"}]

# 2) 已拿到的网关 key（只有 key 也能用，能聊天、不能查积分/续期）
sk-xxxxxxxxxxxxxxxx

# 3) 回调链接（每行一条，code 有时效，弄到就尽快导）
aoe://auth/callback?code=xxxx&state=yyyy

# 4) access 与 refresh 成对
<access_token>|<refresh_token>
```

行为：自动去重（同一 code / token / key 只导一次，成功结果再按 uid 去重）、并发 4 路换取 token、逐行报错（第 N 行无法识别不会阻断其它行）。

> 如果选的文件里解析不出凭据，插件会退回「读本机 Floatboat 客户端」的旧行为（客户端里登录过几个账号就导入几个）。

### 多台机器 / 多份客户端数据

本机导入支持扫描多个目录（默认只扫当前平台的 userData 目录）：

- 环境变量 `FLOATBOAT_IMPORT_DIRS`：Windows 用 `;` 分隔，macOS/Linux 用 `:`，例如
  `D:\backup\Floatboat;E:\old\floatboat`；
- 或插件选项 `importDirs: ["D:\\backup\\Floatboat"]`。

想一次性导出成账号文件再导入：

```bash
node scripts/export-accounts.mjs --out accounts.jsonl --dir "D:\\backup\\Floatboat"
# 然后 magpie「导入账号」选 accounts.jsonl
```

导出脚本默认写文件、不往终端打印 token；加 `--stdout` 才输出（注意场合）。

### 批量浏览器登录（要收验证码时用）

每个号都要收短信/邮箱验证码、或走 Google 授权，没法完全无人值守，就用这个脚本：一次弹一个窗口，登完自动记一条、接着弹下一个。

```bash
node scripts/login-accounts.mjs --out accounts.jsonl            # 每登完一个问你继续不
node scripts/login-accounts.mjs --out accounts.jsonl --count 5  # 登 5 个就停
node scripts/login-accounts.mjs --out accounts.jsonl --count 5 --yes  # 连续开 5 个，不询问
```

逐条追加写文件，Ctrl+C 随时停；已经登上的不会丢。跑完在 magpie「导入账号」选 `accounts.jsonl`。

> **Windows 双击版**：直接双击 `scripts\login-accounts.cmd`。会自动找 Node、必要时装依赖、把结果存到桌面 `accounts.jsonl`，结束后打开所在文件夹。

### 导出账号（Windows 双击）

双击 `scripts\export-accounts.cmd` 即可；也可以把某个客户端数据文件夹**拖到这个 .cmd 上**，它会把该目录当作额外数据源扫描。输出同样在桌面 `accounts.jsonl`。

## 自检

```bash
node scripts/smoke.mjs
node --test tests/*.test.mjs
```

## License

MIT
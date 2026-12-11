# 推送到 GitHub

本仓库已经初始化并提交（分支 `main`），远程也已配置：

```
origin  https://github.com/ZhangEnHao/zhihu-studio.git
```

在**能访问 github.com** 的机器上执行：

```bash
cd zhihu-studio
git push -u origin main
```

首次推送会要求认证，两种方式任选。

## 方式一：Personal Access Token（HTTPS）

1. GitHub → Settings → Developer settings → Personal access tokens → Tokens (classic)
2. 勾选 `repo` 权限，生成后复制
3. 推送时用户名填你的 GitHub 账号，密码处粘 token：

```bash
git push -u origin main
# Username: ZhangEnHao
# Password: <粘贴 token>
```

想避免每次输入（token 会明文存在凭据管理器里，注意风险）：

```bash
git config --global credential.helper manager   # Windows 推荐
```

## 方式二：SSH

```bash
git remote set-url origin git@github.com:ZhangEnHao/zhihu-studio.git
ssh -T git@github.com          # 验证
git push -u origin main
```

## 如果远程仓库已经有内容

仓库刚建的空仓库可以直接推；如果它已经有 README 等初始提交，先合并再推：

```bash
git pull --rebase origin main
git push -u origin main
```

## 推送前最后自检（建议）

```bash
pnpm run build
pnpm test                       # 86 项应全绿
node scripts/check-standalone.mjs   # 确认不依赖 zhihuhelp/
```

## 本环境为什么没推

这个环境访问 github.com 失败（DNS 被污染到 `57.155.223.240`，TCP 443 超时，
`git ls-remote` 报 `schannel: SEC_E_NO_CREDENTIALS`），且没有可用的
`GITHUB_TOKEN` / `gh` CLI / credential helper。所以推送需要在你的机器上完成，
仓库本身已完全就绪。

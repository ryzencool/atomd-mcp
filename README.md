# atomd MCP：外部 AI 访问

让 Claude Code、Claude、ChatGPT 等工具搜索和读取你的 atomd 库。它运行在**你自己的** Cloudflare 里，只能读，不能改。

官方的 atomd Sync 和自建的同步服务器都能用（自建的要 0.7.0 以上）。Cloudflare 免费账号就够。

> 需要 1.20.1 之后的 atomd，还没有发布。

## 部署

1. 在 atomd 里打开 **设置 › AI › 外部 AI 访问**，点「部署到 Cloudflare」。连接码会自动复制。

   也可以点这里：

   [![部署到 Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/ryzencool/atomd-mcp)

2. 把连接码粘贴到 `ATOMD_CODE`，点部署。
3. 打开部署好的地址，点「在 atomd 中完成连接」。

**能登录你的 Cloudflare 的人，也能读到这个库。**

自己用命令行部署也一样：

```sh
npm ci
npx wrangler deploy
npx wrangler secret put ATOMD_CODE   # 粘贴连接码
```

## 使用

- **Claude Code**：atomd 的面板里有一行命令，复制到终端运行。
- **Claude 网页、ChatGPT、Cursor 等能登录（OAuth）的工具**：只填地址 `https://你的地址/mcp`，在打开的页面里填一次访问令牌，以后自动续期。
- **其他工具**：地址同上，请求头带 `Authorization: Bearer <访问令牌>`。

登录页会写明是谁要读：你电脑上的工具，或者一个网站的地址。不是你自己要连的，就取消。

有三个工具：`search` 按词搜索，`read` 读一个文件，`list` 列出文件。只给 `.md` 文件，隐藏文件不给。

## 它怎样工作

- 同步服务器上只有密文。这个程序用一把**只读钥匙**取回密文，用你的 atomd 交给它的密钥解开，在自己的数据库里建搜索索引。
- 第一次读入时就能用，已读入的先能搜到。之后有人提问时检查更新（最多每 30 秒一次），没人用时每 6 小时检查一次。
- 出错会自己再试，间隔越来越长；期间已读入的内容照样能用。
- 在 atomd 里断开后，所有内容、密钥和登录都会删除。即使断开时 atomd 联系不上这个程序，它也会在下次检查时发现只读钥匙已失效，自己停止回答并删除一切。同步服务器只是暂时连不上时不会删除。
- 库密钥、只读钥匙用连接码加密后保存；访问令牌只保存 SHA-256。
- 一个程序只连一个库。换库时，旧库的内容全部删除。

## 限制

- 同步服务器要能从互联网访问。只在家里局域网的服务器，Cloudflare 连不到。
- 大于 8 MB 的单个文件不读。特别大的文件（约 100 万个汉字以上）只有前面的部分能搜到，但能读到全文。
- Cloudflare 免费版每天能写 10 万行，约合第一次读入 2.5 万个文件；更大的库第二天接着读。

## 换连接码、更新

- 换连接码：在 Cloudflare 的 **设置 › 变量和机密** 里改 `ATOMD_CODE`，再从 atomd 重新连接。
- 更新：部署时 Cloudflare 在你的 GitHub 或 GitLab 里建了一个仓库，把新版本的文件放进去就会自动部署。连接不受影响。

## 许可

[AGPL-3.0-only](LICENSE)。`src/reader/` 是 atomd 编译好的解密和分词程序，可以随本程序一起使用和分发。

这个仓库由 atomd 发布，问题请提到 Issues。

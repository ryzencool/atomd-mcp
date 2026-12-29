# atomd MCP：外部 AI 访问

让 Claude Code、Claude、ChatGPT 等工具搜索和读取你的 atomd 库，只能读，不能改。它运行在**你自己的** Cloudflare 或服务器上，官方的 atomd Sync 和自建的同步服务器（0.7.0 以上）都能用。

> 需要 1.20.1 之后的 atomd，还没有发布。

## 部署

在 atomd 里打开 **设置 › AI › 外部 AI 访问**，选一种：

| | Cloudflare | 自己的服务器 |
|---|---|---|
| 要准备 | 一个免费账号 | 装了 Docker 的机器，x86 或 ARM |
| 同步服务器只在家里局域网 | 连不到 | 可以 |
| Claude 网页、ChatGPT | 可以 | 要有公网 https 域名 |
| Claude Code 等本机工具 | 可以 | 局域网里就可以 |
| 解开后的内容在哪 | 你的 Cloudflare | 你的服务器 |

### Cloudflare

1. 点「部署到 Cloudflare」，连接码会自动复制。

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

### 自己的服务器

1. 点「部署到自己的服务器」，会复制下面这行命令，连接码已经填好。
2. 在服务器上运行：

   ```sh
   docker run -d --name atomd-mcp --restart unless-stopped -p 8788:8787 -v atomd-mcp:/data -e ATOMD_CODE=<连接码> ghcr.io/ryzencool/atomd-mcp:1
   ```

3. 打开 `http://服务器地址:8788`，点「在 atomd 中完成连接」。

**能登录这台服务器的人，也能读到这个库。**

想用 Docker Compose：下载 [compose.yaml](compose.yaml)，旁边建一个 `.env`，写一行 `ATOMD_CODE=<连接码>`，运行 `docker compose up -d`。

**从公网访问必须是 https**，要给 Claude 网页或 ChatGPT 用时也是。[Caddy](https://caddyserver.com) 会自动申请证书，写两行就行：

```
mcp.example.com {
	reverse_proxy 127.0.0.1:8788
}
```

用 Nginx 等其他反向代理时，要保留域名并说明是 https：

```nginx
proxy_set_header Host $http_host;
proxy_set_header X-Forwarded-Proto $scheme;
proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
```

先配好域名，再从 `https://` 的地址完成连接：连上以后，程序只认当时的那个地址。同步服务器的地址不能是 `localhost` 或 `nas.local` 这样的名字，容器里连不到，要用局域网 IP 或域名。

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

- 部署在 Cloudflare 时，同步服务器要能从互联网访问。
- 大于 8 MB 的单个文件不读。特别大的文件（约 100 万个汉字以上）只有前面的部分能搜到，但能读到全文。
- Cloudflare 免费版每天能写 10 万行，约合第一次读入 2.5 万个文件；更大的库第二天接着读。

## 更新

- **Cloudflare**：部署时 Cloudflare 在你的 GitHub 或 GitLab 里建了一个仓库，把新版本的文件放进去就会自动部署。
- **自己的服务器**：用 Compose 时运行 `docker compose pull && docker compose up -d`。用一行命令启动的：

  ```sh
  docker pull ghcr.io/ryzencool/atomd-mcp:1
  code=$(docker inspect atomd-mcp --format '{{range .Config.Env}}{{println .}}{{end}}' | sed -n 's/^ATOMD_CODE=//p')
  docker rm -f atomd-mcp
  docker run -d --name atomd-mcp --restart unless-stopped -p 8788:8787 -v atomd-mcp:/data -e ATOMD_CODE="$code" ghcr.io/ryzencool/atomd-mcp:1
  ```

两种更新后连接都不受影响。要换连接码，改掉 `ATOMD_CODE`，再从 atomd 重新连接；用一行命令启动的，先运行 `docker rm -f atomd-mcp`，再运行 atomd 新复制的命令。

不用备份：数据丢了，从 atomd 重新连接就会重新读入。各版本的改动见 [CHANGELOG.md](CHANGELOG.md)。

## 许可

[AGPL-3.0-only](LICENSE)。`src/reader/` 是 atomd 编译好的解密和分词程序，可以随本程序一起使用和分发。

这个仓库由 atomd 发布，问题请提到 Issues。

# Watching 2gether

自托管观影房间。房主发邀请，所有成员都可以播放、暂停、拖进度和切换片源。每个浏览器独立请求 HTTPS 视频，房间服务同步播放状态、聊天和弹幕。

## Windows 本地启动

需要 Node.js 24。在项目目录打开 PowerShell。

```powershell
npm.cmd ci
npm.cmd start
```

打开 [http://127.0.0.1:8787](http://127.0.0.1:8787)，创建房间。页面内置 **Sintel 预告片**（MP4）和 **Big Buck Bunny**（HLS）。也可以添加自己的 HTTPS 点播地址。MP4 应支持 Range 请求，供浏览器跳进度。Chromium 播放 HLS 时，清单、分片和密钥都需要 HTTPS 并允许跨源 GET。iPhone Safari 优先使用原生 HLS。 [hls.js 兼容性与 CORS](https://github.com/video-dev/hls.js#compatibility)

通过「管理邀请」生成并复制链接。每个房间同时有一条有效邀请，可以选择 15 分钟、1 小时、24 小时或永久有效。永久邀请随房间保存，服务重启后仍可使用。手动撤销或生成新邀请会使旧链接失效。已加入的成员可用固定房间地址刷新或重连。成员身份保存在该浏览器、该站点的本地存储里。同一浏览器的普通标签页共享身份，测试不同成员时请用独立浏览器、浏览器配置文件或设备。

房间、播放状态和最近 100 条聊天保存在 SQLite 中。Windows 默认写入 `data/`，Compose 使用命名卷。拖动进度条时界面显示预览位置，松手才提交。片源切换后从开头对齐。当前支持可跳转的 MP4 和 HLS 点播。Libvio 和 LiveKit 语音仍待接入。

## 搜片、分类和选集

进入房间即加载片库。宽屏在播放器右侧浏览，手机和平板竖屏可以点「逛片库」直达影片列表。海报卡展示片名、年份、地区、分类和更新状态，支持搜索、分类和分页。点击海报可查看片源提供的简介、导演、主演、语言、上映日期等资料。选好剧集后点「在房间播放」，全房间同步从头播放。当前影片的选集菜单、上一集和下一集位于播放器下方，晚加入和刷新的成员也能使用。点「其他片源」可选样片或填写 HTTPS 点播地址。

进度条和画面横向拖动均支持松手同步，画面横拖适合微调，进度条可跳到全片任意位置。多人播放时，拖动会让正在观看的成员先加载新位置，再一起恢复播放。等待 5 秒后可以点「先播放」，也可以继续等大家就绪。在暂停时拖动仍保持暂停。弹幕从进度条下方直接发送。「房间聊天」默认收起，展开可发普通消息。普通消息和带有「弹幕」标记的消息合计保留最近 100 条，刷新后仅作为记录展示。关闭「显示弹幕」只影响本机画面。

展开播放器下方的「成员进度」，可以对照各台设备上报的实际播放位置、播放状态和相差秒数。前台页面每秒更新一次，超过 4 秒未收到采样会标为「进度未更新」。全屏也可展开查看。

播放器控制栏的「全屏」会放大画面。全屏时点一下画面可唤出控制栏，再发弹幕或展开「房间聊天」。打字或查看聊天时控制栏保持可见。浏览器不支持播放器全屏时，播放器会铺满网页可视区域，弹幕和聊天仍可用。

影片库的「片源目录」可选非凡或西瓜。非凡使用 `ffm3u8` 线路，`ffzy5.tv` 查询失败时会请求同库的 `api.ffzyapi.com`。西瓜使用 `caiji.xgzyapi.com` 的 `xiguam3u8` 线路。片源目录下拉框只影响本机搜片。在详情里点「在房间播放」后，房间服务把同一集和同一条地址同步给所有成员，各浏览器直连该片源的 HLS 清单和分片。 [LunaTV-config](https://github.com/hafrey1/LunaTV-config/blob/main/jin18.json) · [西瓜线路说明](https://xgzy1.tv/help/)

Windows 本地启动默认启用非凡和西瓜，可用 `$env:ENABLE_FFZY = '0'` 和 `$env:ENABLE_XIGUA = '0'` 分别关闭。Compose 默认只提供内置的 Blender 样片。需要在私有测试部署中启用两个目录时，在 `.env` 中设置 `ENABLE_FFZY=1` 和 `ENABLE_XIGUA=1` 后运行 `docker compose up -d --build room`。公开启用前按实际部署范围核对片源授权。

验收时可搜《长安的荔枝》，在电影详情看到 1 条正片，在剧版看到 35 集。搜《鬼灭之刃》可区分篇章、剧场版和国语版。选《流浪地球》可测试双端起播、暂停、跳转和晚加入。若片源的跨域响应不支持 hls.js，浏览器支持时会尝试原生 HLS。

## 三台设备验收

**先用同一 Wi-Fi。** 在 Windows 中用 `ipconfig` 找到 WLAN 的 IPv4 地址。用下列命令启动局域网监听，替换为你看到的地址。

```powershell
$env:HOST = '<你的 WLAN IPv4 地址>'
npm.cmd start
```

三台设备都打开 `http://<你的 WLAN IPv4 地址>:8787`。如 Windows 防火墙询问，选择专用网络。同一次验收从这个地址创建房间和复制邀请，使链接能在 Wi-Fi 内打开。局域网用 HTTP/WS，片源仍用 HTTPS。如果当前网络无法读写剪贴板，可以从邀请对话框手动复制。

1. Windows Chrome 或 Edge 创建房间，向 iPhone Safari 和第三台设备发送同一邀请。三台分别填写昵称，确认房间显示三人在线。iPhone 点「加入并播放」并确认声音和内联画面。如果 Safari 拦截自动续播，点画面中的「点击继续」。 [Apple 的 Safari 视频播放说明](https://developer.apple.com/documentation/webkit/delivering-video-content-for-safari)
2. 在 Windows 播放，在 iPhone 暂停，在第三台设备拖进度条。拖动时观察其他设备，松手后才应跳转。两台设备几乎同时操作时，三台应收敛到服务器最后接受的状态。
3. 选另一段测试片并播放，三台应切换到同一片源。将 iPhone 切到后台十几秒再回来，或短暂断开它的网络后恢复。同房间的设备应继续走进度。恢复流畅后对照三台实际播放时间，以约 2 秒以内为验收目标，同时观察是否反复跳转或缓冲。
4. 发一条聊天和一条弹幕。关闭一台设备的「显示弹幕」，确认另外两台仍看到新弹幕。刷新或往回拖，确认聊天还在、旧弹幕不重放。房主撤销邀请后，用一份全新浏览器会话打开旧链接，确认无法加入，原成员可以刷新重连。
5. Windows 按 F12 打开 Network，播放两种格式。MP4 的视频 Range 请求应到 `media.w3.org`，HLS 的 `.m3u8` 与 `.ts` 请求应到 `test-streams.mux.dev`。房间地址提供网页、脚本和 `/ws`，视频请求走片源域名。在 iPhone 端可用 Mac 的 Safari Web Inspector 查相同的请求域名。

**再用 iPhone 手机流量。** 手机关闭 Wi-Fi，连接 Tailscale，用 Safari 打开下文的 Linux Tailscale 地址。房主也从同一地址建房并生成新邀请。重复加入、播放、暂停、拖动和断网恢复。DevTools 应显示发往 Linux Tailscale 地址的 WebSocket 连接，以及发往原片源域名的视频请求。

## CasaOS / Debian

在服务器上打开项目目录并运行 Compose。观影服务默认映射到主机的 `127.0.0.1:8787`，Dozzle 实时日志映射到 `127.0.0.1:8788`。

```bash
docker compose up -d --build
docker compose ps
curl -fsS http://127.0.0.1:8787/healthz
```

采用默认监听地址时，在 Windows 上保持下面的 SSH 转发运行，即可打开 `http://127.0.0.1:18787` 看观影页面，或打开 `http://127.0.0.1:18788` 看实时日志。把最后一项换成你的 SSH 登录目标。

```powershell
ssh -N -L 18787:127.0.0.1:8787 -L 18788:127.0.0.1:8788 user@server.example
```

在 CasaOS 首页打开「一起看」卡片的菜单，进入「设置」，点击「终端与日志」图标并切换到「日志」。CasaOS 每 5 秒刷新一次应用日志。Dozzle 可通过上面的 SSH 转发查看 `room` 的实时日志流，也可以在服务器执行 `docker compose logs -f --tail=100 room`。每个容器的标准输出和错误输出由 Docker 轮转，每个文件到 20 MB 后轮转，最多保留 3 个文件，旧日志压缩。

### 通过 Tailscale 邀请

在服务器上运行 `tailscale ip -4`，把返回的 IPv4 地址写入项目本地 `.env` 的 `WATCH_BIND_IP`，然后运行 `docker compose up -d`。观影服务会监听该地址的 8787 端口，可通过 `http://<服务器的 Tailscale IPv4>:8787/healthz` 检查。若使用上面的观影 SSH 转发，把第一个 `-L` 中的目标地址改成该 Tailscale IPv4。

房主和访客连接同一个 tailnet 后，打开 `http://<服务器的 Tailscale IPv4>:8787/`。在 Tailscale 管理台仅允许访客访问该服务器的 TCP 8787，再由房主在「管理邀请」中生成观影邀请。 [Tailscale Grants](https://tailscale.com/docs/reference/syntax/grants)

房间数据库仍在 `rooms` 命名卷里。浏览器按站点地址保存房主和成员身份，切换地址时这些身份不会自动迁移。

## 自动化验收

```powershell
npx.cmd playwright install chromium
npm.cmd test
```

测试在独立的本地端口和临时数据库上运行，使用 Chrome for Testing 和已安装的 Edge。每轮主流程使用三个隔离会话，其中一个使用手机尺寸。测试需要能访问两个公开片源。只运行其中一个浏览器可用 `npm.cmd test -- --project=chrome` 或 `--project=edge`。

常规测试仍请求真实非凡目录。测试浏览器复用公开 MP4 和 HLS 样片的媒体数据，并将非凡清单映射到公开 HLS 样片，便于重复检查播放同步。播放器正式运行时使用目录下发的原始片源。用以下 PowerShell 命令验证真实的非凡 CDN。

```powershell
$env:WATCH_TEST_LIVE = '1'
npm.cmd test -- catalog.spec.js --grep 'synchronizes a chosen film'
Remove-Item Env:WATCH_TEST_LIVE
```

真实非凡备用入口返回了《长安的荔枝》的电影版和剧版，模拟主入口 503 后也能继续搜索。《流浪地球》在 Chrome for Testing 的两个独立会话通过一轮真实 CDN 起播、暂停、跳转和晚加入，Edge 的真实 CDN 复跑遇到间歇加载故障。

### 本次验证记录

| 项目 | 结果 |
| --- | --- |
| Windows Chrome for Testing 和 Edge | 6 项通过。三会话覆盖邀请复制、加入、撤销和过期，播放、暂停、拖动松手、并发操作、切集后拒绝旧操作、聊天、弹幕开关及刷新。 |
| 断线和缓冲 | 模拟浏览器离线后重新连接。手动跳转时延迟一台会话的 HLS 分片，其他会话停在目标位置等待，分片放行后一起开播。 |
| 播放中的自动跳转 | 双客户端 MP4 回归检查 1.5 秒稳定落后时的实际倍速和跳转数。另制造 5.5 秒落后，分别模拟本机缓冲不足、目标位置尚未缓存和恢复可用的缓冲区，检查自动校正及随后手动拖动。 |
| 真实 HLS 连播抽样 | 两个独立 Edge 会话直连公开 Big Buck Bunny HLS。两端均出画后观察约 30 秒，各出现 2 次等待缓冲，未检测到进度改写。每 2 秒读取一次两端实际进度，最大时差为 7.60 秒。持续缓冲时，设备间距可以超过约 2 秒的流畅播放目标。 |
| 片源请求 | 每个测试会话都请求了 W3C 的 MP4 和 Mux 测试 CDN 的 HLS 清单及分片。房间服务没有收到浏览器的媒体请求。 |
| HTTP 和 HTTPS | 同一台 Windows 的两个 Edge 会话通过 WLAN IPv4 创建和加入房间。本机 HTTPS 反代下，Chrome 通过一条 WSS 连接创建房间。 |
| 实体设备待验 | iPhone Safari 的有声内联播放、真实后台恢复、切 Wi-Fi 和手机流量、与 Windows 及第三台设备同步。浏览器自动化模拟了自动播放被拦截后的「点击继续」。 |

连续播放时，每台设备用实际播放位置对照房间时钟。稳定误差在 2 秒内保持原速；同方向的小误差持续扩大时轻微调速。偏差超过 2 秒时通常用 0.97 或 1.03 倍速，偏差超过 4 秒且本地有至少 4 秒缓冲时，按误差在 0.88～1.12 倍之间调整。缓冲恢复后的头 4 秒或前方缓冲不足 2 秒时保持原速。

普通房间状态通过调速校正。只有原位置几乎没有缓存、仍无法播放、当前没有跳转在执行、且等待和落后均达到 8 秒时，才尝试重新定位。两次缓冲恢复定位至少间隔 30 秒。迟加入或从暂停恢复时，偏差超过 4 秒且目标已缓冲可以先定位；偏差达到 15 秒时允许在起播前请求新的位置。

主动拖动的版本号随房间状态保存，重连时仍能识别错过的拖动。暂停会停在各自看到的画面；房间自然结束时，仍在播放的设备可以看完自己的片尾。弹幕按接收时刻显示。协议和界面设计参考了 [Syncplay](https://syncplay.pl/about/protocol/)、[SyncTube](https://github.com/RblSb/SyncTube) 和 [ArtPlayer 弹幕](https://artplayer.org/document/plugin/danmuku)。

# 托管小程序后端

这个项目运行在自己的服务器上。小程序用 `wx.login` 获取一次性登录码，服务端向微信换取 OpenID。业务接口、数据库和图片由本项目处理。微信小程序码仍通过微信官方接口生成。

## Mac 本机联调

在后端目录执行 `npm ci`，然后运行 `npm run dev`。微信开发者工具的开发版默认访问 `http://127.0.0.1:3000`。涉及本机 HTTP 时，在开发者工具的本地设置中启用开发环境跳过域名校验。 [微信网络文档](https://developers.weixin.qq.com/miniprogram/dev/framework/ability/network.html)

开发服务默认监听本机回环地址，使用独立测试数据和教师测试身份。停止服务后可用 `npm run dev -- parent` 切换成家长，切换后在工具里重新编译小程序。需要对接真实微信身份和发码时，配置有效的本机 `.env` 并运行 `npm start`。手机体验版和正式版通过已配置的 HTTPS 域名连接。

## 同一 Wi-Fi 的真机调试

让手机和 Mac 连接同一 Wi-Fi，先在后端 `.env` 配置当前小程序的 `WX_APPID` 和 `WX_APP_SECRET`。在后端目录用 `npm run dev -- --lan <Mac 的私有 IPv4>` 启动服务，再在另一个终端运行 `npm run dev:link -- <同一个 IPv4>`。例如 WLAN 接口是 `en0` 时，可用 `ipconfig getifaddr en0` 查地址。每次重启 Wi-Fi 服务后重新运行 `dev:link`，更新开发者工具私有编译配置中的联调凭据。

在工具栏的编译模式下拉选择「本地真机联调」，重新点击「真机调试」并用手机扫新码。该模式使用本地测试数据和真实微信身份，未绑定的微信号默认进入家长界面，可使用平台开放的实用工具，通过扫码绑定机构后使用托管功能。此模式只接受开发版的局域网连接，Wi-Fi 服务校验联调凭据，再通过微信换取当前账号身份。如果手机连不上，用其浏览器检查 `http://<Mac 的私有 IPv4>:3000/healthz`，核对同一 Wi-Fi 是否允许设备间访问。 [微信网络文档](https://developers.weixin.qq.com/miniprogram/dev/framework/ability/network.html)

## 网页管理后台

本地在后端目录运行 `npm run admin:dev`。它在 `127.0.0.1:3001` 提供管理接口，与小程序的离线服务共用 `data/dev/tuoguan.sqlite`。在 `tuoguan_web` 执行 `npm ci` 和 `npm run dev`，然后访问 `http://127.0.0.1:5173/`。首次启动生成本机账号和密码，保存在后端 `data/dev/admin-login.txt`。

超级管理员可为机构管理员分别设置可访问机构和菜单。已有账号默认保留「人员管理」权限。菜单权限修改后，该账号的下一次后台请求使用最新授权。两个角色都可在网页后台修改自己的密码，超级管理员还可在「后台账号」重置机构管理员的密码。新设密码须为 8–128 个字符。改密或重置后，该账号须重新登录。

本机后台读取 `.env` 中的 `WX_APPID` 和 `WX_APP_SECRET`。配置齐全后，「登记码」会生成微信小程序码，可用微信「扫一扫」打开选中的小程序版本。扫码后提交的登记会写入该小程序版本所连接的后端。两项都留空时，本机后台提供联调二维码，需在连接本机后端的开发版小程序内点「扫描机构二维码」识别。

切换发码方式时沿用已有的机构登记码。已停用的码需手动恢复。只有选择「更换」才会替换现有登记码。

部署时在 `tuoguan_web` 执行 `npm ci` 和 `npm run build`，把 `dist` 上传到服务器，并将其绝对路径填入后端 `.env` 的 `ADMIN_WEB_DIR`。在服务器后端目录运行 `npm run admin:init -- <用户名>`，从命令提示的文件中读取登录密码，并把 `ADMIN_USERNAME`、`ADMIN_PASSWORD_HASH` 两行写入 `.env`。重启服务后，在后端 HTTPS 域名下使用 `/admin/` 登录。超级管理员首次登录使用部署密码，在网页修改后的密码哈希随 SQLite 数据一起持久化，后续登录使用新密码。

## 宝塔部署

1. 在服务器安装 **Node.js 24 LTS**。本项目最低支持 Node.js 22.15，使用 Node 自带的 SQLite。Linux 与 Windows 都可运行。将项目文件上传到宝塔服务器的项目目录，在该目录执行 `npm ci --omit=dev`。
2. 将 `.env.example` 复制为 `.env`。填写同一微信小程序的 `WX_APPID` 和 `WX_APP_SECRET`，把 `PUBLIC_ORIGIN` 改为面向小程序的实际 HTTPS 根域名。运行 `.env.example` 内的命令生成 `MEDIA_TICKET_KEY`。凭据只保存在服务器。
3. 在宝塔的 Node 项目管理器或系统服务中使用项目目录作为工作目录，启动命令为 `npm start`。先用 `http://127.0.0.1:3000/healthz` 检查服务。提供商镜像未安装 Node 项目管理器时，也可使用可持续运行的系统服务运行同一命令。
4. 在宝塔创建 HTTPS 站点，将访问转发到 `http://127.0.0.1:3000`。使用单个 Node 进程。代理允许至少 12 MiB 的请求体，并关闭对 `/api/v1/media/` URL 的访问日志和缓存。媒体链接包含访问凭证。站点的公开文件目录与 `DATA_DIR` 保持分离。
5. 在小程序项目 `miniprogram/config.js` 将生产 `PUBLIC_ORIGIN` 用于体验版 (`trial`) 和正式版 (`release`)。将生产 HTTPS 域名加入微信公众平台的 `request`、`uploadFile` 和 `downloadFile` 合法域名。开发版沿用本机和同一 Wi-Fi 的联调配置。 [微信网络文档](https://developers.weixin.qq.com/miniprogram/dev/framework/ability/network.html)

Nginx 反向代理时可选用下列配置片段。宝塔已生成同类 `location` 时，在现有规则上调整；Windows 使用 IIS 等代理时，配置同等的反向代理和请求体大小即可。

```nginx
client_max_body_size 12m;

location /api/v1/media/ {
    access_log off;
    proxy_cache off;
    proxy_pass http://127.0.0.1:3000;
}

location /api/v1/stories/media/ {
    access_log off;
    proxy_cache off;
    proxy_pass http://127.0.0.1:3000;
}

location /admin-api/stories {
    client_max_body_size 34m;
    proxy_pass http://127.0.0.1:3000;
}

location ~ ^/(?:api/v1/homework/attachments|admin-api/organizations/[^/]+/students/[^/]+/homework/attachments)$ {
    client_max_body_size 32m;
    proxy_pass http://127.0.0.1:3000;
}

location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
}
```

## 运行日志与网络安全协助

`npm start` 在 `DATA_DIR/security-logs/` 按 UTC 日期记录小程序和管理后台 API 的访问及操作审计。每条日志含请求时间、路由模板、HTTP 方法、结果、来源 IP、可核实的源端口、目标域名与地址及已验证账号的代号。作业、反馈、餐食和日常等主要操作另记录操作名称，并按白名单提取日期、分页、业务状态、结果数量和已知错误码等摘要。账号代号由服务端密钥派生，办理依法调取时限授权人员核对。原始请求地址、请求及响应正文、Cookie、登录凭据、分享链接凭据和设备硬件标识不进入日志。

每天首次成功写入时清理超过保留范围的审计文件，保留至少 190 天。这里只归档部署生效后的请求，业务发布和登记记录仍由原数据库保存。生产部署后验证新日志实际有写入且可正常清理，审计目录不得被站点公开访问。Windows 上核对目录 ACL，限制到运行账号及授权运维人员。

生产 Caddy 直接接受已验证的客户端连接时，可在现有 `reverse_proxy` 中覆盖以下字段。目标地址按该服务实际公网地址填写。Node 端须保持仅监听环回地址，确认代理覆盖这两个字段后再设置 `SECURITY_TRUST_PROXY_METADATA=1` 并重启后端：

```caddyfile
reverse_proxy 127.0.0.1:3003 {
    header_up X-Mmw-Client-Port {remote_port}
    header_up X-Mmw-Target-Address 203.0.113.10
}
```

生产验证时发起一次测试请求，确认日志中的来源与实际连接一致，再检查部署日期、保留规则和审计目录访问权限。若 HTTPS 入口还有 CDN 或其他上游代理，不用中间代理的端口替代用户源端口。

小程序在「我的 → 联系我们」公示网络安全投诉举报渠道。安全管理负责人负责按实际来件受理、登记、核查、处置和反馈，记录接收时间、涉及页面、核查结果、措施及反馈时间。收到主管部门依法提出的要求后，由负责人核对来函单位及范围，按指定方式提供已留存的必要记录并登记交接情况。

## 小程序详情分享

餐食、日常、每周菜谱和作业完成反馈的新卡片可供未绑定机构的微信用户查看。分享凭证长期有效，仅允许读取指定记录的最新详情及当前附件。删除原记录后，卡片显示内容已删除。详情之外的页面继续按账号与机构权限访问。部署与重启时保留原 `MEDIA_TICKET_KEY`，已有卡片才能继续使用。

## 实用工具终身会员

实用工具终身会员为一次性道具直购，后台默认显示 39.90 元。权益随同一个微信账号跨机构使用。服务端通过微信查询确认实付金额后发放权益，收到有效退款结果后收回该订单对应的权益。订单与权益记录随 `tuoguan.sqlite` 备份。

1. 在微信公众平台「支付与交易 → 虚拟支付」开通个人主体虚拟支付，在「道具管理」创建会员道具，设置价格并发布。需要 iOS 支付时，完善小程序简称并在虚拟支付基本配置开通苹果 IAP。
2. 在实际承接付款的环境 `.env` 填写该小程序的 `WX_APPID` 和 `WX_APP_SECRET`。用超级管理员登录网页版，进入「三方信息 → 微信小程序虚拟支付」，确认 AppID 与 `WX_APPID` 一致，填写 OfferID、现网 AppKey、会员价格和已发布的道具 ID。价格须与微信平台发布的道具价格一致。保存后，新订单和小程序 Banner 使用最新价格，历史订单按下单时的价格和道具核对。尚未保存网页对应配置时，兼容原 `WX_VIRTUAL_PAY_OFFER_ID`、`WX_VIRTUAL_PAY_APP_KEY` 和 `WX_VIRTUAL_PAY_PRODUCT_ID`。支付环境为现网 `env=0`，本机联调可预览价格，付款保持禁用。
3. 将该环境的 HTTPS 地址加上 `/api/v1/tools/membership/notify` 作为消息推送地址，在微信后台选择安全模式与 JSON 格式。先在「三方信息 → 微信小程序虚拟支付」保存同一组消息推送 Token 和 EncodingAESKey，再在微信后台保存推送地址并启用道具发货推送。网页保存立即生效。网页未保存对应项时兼容原环境变量 `WX_VIRTUAL_PAY_NOTIFY_TOKEN` 和 `WX_VIRTUAL_PAY_ENCODING_AES_KEY`。
4. 部署后用真机验证付款、回调发货、恢复会员状态和账单。在已登录设备复核机构切换、横幅、故事和工具入口的免广告权益。支付回调丢失时，服务端会定时查询待处理订单，也可以在小程序再次进入工具页时查询开通结果。

网页保存的凭据加密保存在当前环境 `DATA_DIR/tool-membership/` 下，备份时保留该目录中的配置和密钥文件。超级管理员可在配置页面明文查看和编辑现网 AppKey、消息推送 Token 与 EncodingAESKey。消息推送凭据留空保留已保存的值，AppKey 在 AppID 和 OfferID 相同时可留空保留原值。

超级管理员可配置激励视频关闭后的会员开通弹窗。开关默认关闭，开启后默认每天最多一次，填写 0 次即暂停展示。次数按北京时间和微信账号累计，多设备共用。终身会员无需展示开通弹窗，本机联调支持预览。

超级管理员可在「会员订单」按下单日期、状态和订单标识查询实用工具会员订单。日期按北京时间，Web 以元显示金额，汇总覆盖筛选后的全部订单。实付时间和累计退款来自微信查单。早期已支付订单使用当时已核验的价格，早期退款单缺失的金额会标记为待核对。筛选结果中含有退款金额待核对的订单时，订单净额留空。 [微信虚拟支付查单](https://developers.weixin.qq.com/miniprogram/dev/server/API/VirtualPayment/api_query_order.html)

服务端分批复查超过 24 小时未核对的已开通和退款金额待核对订单。超级管理员可在订单行点「同步微信状态」立即查单。查到退款后同步更新该订单的会员权益和汇总金额。

订单列表按下单微信账号显示当前有效绑定的学生姓名、所属机构和下单家长的绑定资料。家长跨机构绑定或绑定多个学生时逐一列出，每个学生对应自己的家长关系。解绑或停用后会从历史订单的关联学生中同步移除。

[微信个人主体虚拟支付](https://developers.weixin.qq.com/miniprogram/dev/platform-capabilities/business-capabilities/virtual-payment/person) · [消息推送](https://developers.weixin.qq.com/miniprogram/dev/framework/server-ability/message-push.html)

## 试卷手写擦除

超级管理员在「实用工具 → 平台工具目录」配置 `handwriting-erase` 的可见范围、广告开关、触发概率及教师端免广告。广告次数独立保存在 `handwritingEraseAd`，`freeUses` 默认 3 次，`rewardUses` 默认 5 次。

在「三方信息」填写已开通「自动擦除手写文字」的合合 TextIn App ID 与 Secret Code，再保存合合配置。托管后端直接调用 `https://api.textin.com/ai/service/v1/handwritten_erase`，将清图返回给小程序。

TextIn Secret Code 在服务端加密存储，平台超级管理员登录后可查看原值。App ID 不变时，Secret Code 留空保留当前密钥。更换 App ID 时同时填写新密钥，清空两项后保存可移除配置。

填写有道账号可为擦除图自动框题。选题导出时，托管后端使用同一个账号的「整题识别（含公式）」处理选中的题目，小程序按选择顺序排入 A4 PDF，留出答题区域。自动切题不可用时可手动框选，单题文字或公式识别失败时使用这道题的裁剪图片。整卷导出直接使用清图。

TextIn 返回 `40102` 时，核对工作台提供的 App ID 与 Secret Code。返回 `40103` 时，检查服务出口 IP 白名单。返回 `40008` 时，检查账号是否开通自动擦除手写文字。 [TextIn 官方接口文档](https://www.textin.com/document/text_auto_removal)

先用开发版联调本机服务，再用微信体验版和合成样卷验收生产服务的上传、擦除与选题。

## 开通机构

用超级管理员账号进入网页后台，新增机构后为机构管理员账号分配管理范围。打开机构的「登记码」后，教师、家长登记码自动生成并显示在卡片上。固定码可以长期使用，也可以停用或更换。取得真实小程序码需要对接微信服务。 [微信小程序码文档](https://developers.weixin.qq.com/miniprogram/dev/server/API/qrcode-link/qr-code/api_getunlimitedqrcode.html)

教师扫码提交资料，审核启用后进入教师端。后台也可以先建教师档案，再在审核时关联到提交申请的微信账号。首次家长登记由机构核对，选定已有学生或核实新生后，后台审核即完成绑定。一位家长可以绑定同机构的多个孩子，一个孩子也可以绑定多位家长。新生审核通过后分配给本机构当时已启用的所有老师。已有的负责老师名单在追加家长绑定时保留。后台可在学生编辑或批量分配中调整名单，名单中的老师可查看作业并共同维护同一份每日完成反馈。

超级管理员可以归档机构。归档后原登记码失效，小程序成员和机构管理员无法访问该机构。历史业务数据保留，同一机构编号可用于新建独立机构。

## 启蒙故事素材

超级管理员在网页后台「实用工具 → 语音故事 → 故事管理」维护平台故事库。已上架的故事按实用工具总开关、分类和工具的家长端与教师端可见配置开放。故事包含标题、封面、整篇 MP3、可选简介和展示顺序，媒体文件随 SQLite 数据目录备份。

批量导入可在网页选择素材包目录，也可在后端运行下列命令。素材包需要 `story.json` 和 `media/`。清单项从 `modules` 读取，封面取 `coverImage`，整篇音频取 `audioUrl` 或 `media/<故事标识>-full.mp3`。同一故事库内的重复标识会跳过，已有标题、排序、媒体和上架状态保留。

```bash
npm run stories:import -- /path/to/故事素材包 --dry-run
npm run stories:import -- /path/to/故事素材包 --dev --publish
```

`--dev` 使用本机联调库。部署环境使用现有 `.env` 配置的数据库和媒体目录，去掉 `--dev` 即可。默认导入为草稿，需要直接上架时加 `--publish`。反向代理需要为 `/admin-api/stories` 允许至少 34 MiB 请求体，覆盖单条故事的封面和 MP3 一起上传。

## 接口

JSON 业务响应格式为 `{ "ok": true, "data": {} }` 或 `{ "ok": false, "error": { "code": "…", "message": "…" } }`。

| 方法与路径 | 用途 |
| --- | --- |
| `GET /healthz` | 服务运行检查 |
| `POST /api/v1/session` | 传 `{code}` 换取应用会话令牌，可带已加入的 `organizationId` 恢复所选机构 |
| `POST /api/v1/actions` | 传 `{action, …参数}`，支持身份、登记、作业、反馈、动态及学生档案操作 |
| `POST /api/v1/media` | 表单字段 `file` 上传图片，单张最多 8 MiB，返回 `{id,url}` |
| `POST /api/v1/homework/attachments` | 表单字段 `file`、`kind`（`video` 或 `file`）、`name`。单个视频最多 30 MiB，单个文档最多 20 MiB |
| `GET /api/v1/media/:ticket` | 通过短时票据读取媒体，每次重新检查访问权限 |

作业视频的封面由后端从视频提取。依赖安装时会下载 FFmpeg 二进制。如部署主机单独安装了 FFmpeg，可通过 `FFMPEG_PATH` 指定可执行文件。

业务 POST 使用 `Authorization: Bearer <token>`。机构内操作同时发送 `X-Organization-Id`，由服务端核验会话当前机构。登记使用 `enrollmentInspect`、`enrollmentSubmit` 和 `enrollmentList`。家长读取或提交孩子个人记录时带 `studentId`，后端核验此孩子的绑定关系。餐食、日常和每周菜谱向所属机构的成员开放。

## 数据与验证

默认数据目录为 `data/`，数据库为 `tuoguan.sqlite`，图片在 `media/`。生产环境可把 `DATA_DIR` 设置为独立目录。迁移服务器时备份整个数据目录，使用一致的 SQLite 备份，或停服务后复制目录。应把数据库和图片作为同一份备份保存。新部署从空数据库启动，原云环境的旧记录需另外迁移。

已有 SQLite 库首次启动新版时，会迁移旧家长绑定和小程序负责人身份。原负责人转为普通教师，既有学生档案、老师归属和作业记录继续使用原有标识。网页管理权限由超级管理员分配。建议在升级前备份数据库和图片目录。

`npm test` 使用独立临时数据库和测试图片，微信请求由测试替身提供。生产联调须使用实际 AppID 和正式 HTTPS 域名，验证真机登录、扫码绑定和跨机构访问权限。

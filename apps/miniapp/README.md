# 东信智能浴霸微信小程序

当前小程序采用原生微信小程序结构，面向消费者，不复用运维管理员账号或接口。页面包括设备、私有文字对话、产品服务、我的设置，以及设备控制、家庭成员、样机配网。界面、家庭 API 和 BLE 配网客户端已有代码及模拟检查；正式微信登录、真实手机 BLE 配网、家庭认领与整机控制尚未联调验收。

## 正式接入

1. 东信提供已注册小程序的正式 AppID，并授予开发者权限；将 `project.config.json` 中的 `touristappid` 替换为正式 AppID。
2. 在微信小程序后台把 `https://api.zjdongxin.net` 配置为合法 `request` 域名，并确认该域名证书有效。`app.js` 的 `apiBaseUrl` 使用同一地址；正式构建应把开发工具的域名校验开关恢复为开启。
3. 家庭 API 先随兼容版本部署并保持 `CONSUMER_API_ENABLED=false`；备份并执行 PostgreSQL 迁移 `004_consumer_households`、`005_consumer_ai_usage` 后，才在云端私下配置正式微信 AppID/AppSecret、独立消费者令牌密钥和应用数据库连接，启用 `/api/consumer/v1/auth/wechat`。完整发布顺序见[部署说明](../../deploy/README.md#家庭服务分阶段启用)。AppSecret、设备密钥和管理员令牌不得放入小程序包。
4. 每台实体设备需要独立认领码。小程序内扫码接受 `DXBATH:1:<deviceId>:<claimCode>`、含 `v/deviceId/claimCode` 的 JSON，或带 `deviceId/claimCode` 参数的 HTTPS URL。微信小程序码使用 24 字符的一次性认领票据作为 `scene`，跳转 `pages/onboarding/index`；页面先通过消费者接口预览设备，用户确认后才兑换认领。`db:consumer-claim` 命令生成的认领码只向终端输出一次，操作时避免录屏、终端日志和截图泄露，并通过受控流程制作机身码。票据不显示在页面、不写入普通日志，绑定后不能再用于夺取设备；家庭成员通过短时邀请加入。正式小程序码生成及微信真机扫码仍须正式 AppID 后验证。
5. 用两位真实微信用户和一台真实联网样机复核登录、认领、邀请、移除、权限隔离、命令回执、断网与对话隐私，然后才能申请小程序审核。

## 配网入口与验证边界

小程序引导页提供蓝牙配网和热点配网两条入口。`utils/bleProvisioning.js` 已实现微信 BLE 传输和 Security1 客户端，调用 `provisionWifi({setupSsid, setupPassword, wifiSsid, wifiPassword, onStatus})`；对应 C3 `wifi_setup_ble.c` 及独立只编译入口已实现。设备必须明确回报 `{connected:true}` 才显示家庭 Wi-Fi 已连，云端在线仍在绑定后的设备页确认。界面提供六阶段进度、失败重试、页面退出取消及密码清理，不把家庭 Wi-Fi 密码上传云端。当前只有模拟回归和固件构建证据；BLE 客户端、固件和正式微信真机的联测须单独记录，不能由 UI 测试或构建代替。

热点配网为备用路线：小程序辅助连接 `DX-SETUP-*` 热点并复制配网页地址，用户在系统浏览器 `http://192.168.4.1` 输入家庭 Wi-Fi。微信正式小程序不能依赖向本地 HTTP IP 发 `wx.request` 完成生产配网。蓝牙失败后不会自动改用明文传输，用户可自行切换到热点引导。

## 测试

在仓库根目录执行 `npm run verify:miniapp`。该回归使用假的微信 API 和假的消费者服务响应，不需要真实微信账号，也不会访问设备。

需要在微信开发者工具预览未拿到正式 AppID 的界面时，可把 `app.js` 的 `apiBaseUrl` 临时设为本机开发 API，并将 `localDevLogin` 设为 `true`；服务端还必须显式启用仅限非生产环境的消费者开发登录。上线构建必须恢复 HTTPS 地址与 `localDevLogin: false`，不能把开发身份用于实际设备认领。

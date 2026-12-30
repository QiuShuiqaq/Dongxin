# 东信智能浴霸 ESP32-C3 联网语音固件

## 当前产品基线

现有 STM32 样机继续负责已经稳定工作的负载、电机、温控、显示、遥控和安全互锁。ESP32-C3通过独立音频Codec负责联网、在线语音、提示/TTS播放和STM32协议适配；CI1302经STM32接入，负责“小东小东”常驻唤醒、固定命令识别和UART语义ID，不传输在线音频。

```text
CI1302 + 麦克风A / 扬声器A
  唤醒 / 离线命令
             │ UART事件/语义ID
             ▼
现有 STM32 样机
  本地固定命令执行 / 负载安全 / 事件转发
             │ 32字节UART链路
             ▼
ESP32-C3 + 独立音频Codec + 麦克风B / 扬声器B
  Wi-Fi / MQTT / ASR / 规则 / 知识库 / LLM / TTS / 播放
  在线控制请求经原UART链路交STM32校验执行
```

当前合同实施不采用 C3 直接替代 STM32。`direct_control_hal`、`pcf8574` 和旧 MCU 模拟协议保留为研发模拟或降本预研资产，不属于当前样机控制主链路。

## 当前验证状态

| 模块 | 当前状态 |
|---|---|
| `wifi_manager` | C3 Wi-Fi STA 和断线重连已验证 |
| `wifi_setup_portal` | 限时热点、手机浏览器配网及错误密码回退代码已编译；尚未烧录、实板验证 |
| `wifi_setup_ble` | ESP-IDF `protocomm_ble` / Security1、限时窗口及同一 Wi-Fi 候选配置入口已实现；独立 BLE 镜像已完成本地构建，尚未烧录或与真实微信手机联调 |
| `mqtt_agent` | 本地 MQTT 注册、命令、结果、状态和幂等已验证 |
| `voice_engine` | 立创 C3 板按键录音、在线语音和受控播放测试入口 |
| `sample_uart_monitor` | GPIO19接收、GPIO18分级发送，115200 8N1；照明、吹风已取得真实匹配回执 |
| `voice_engine` 在线闭环 | 已支持ASR/规则或LLM、STM32回执判定、短期PCM下载和受控TTS播放，真实效果由研发人员手动验收 |
| `uart_bridge` | 历史 V0.2 模拟协议，与当前 STM32 样机不兼容，禁止启用 |
| `device_controller` / `direct_control_hal` | C3 软件逻辑模拟，不代表 STM32 或真实负载执行 |
| CI1302 | 独立板唤醒及照明词码已有实测；当前经STM32传递事件，不承担在线PCM传输 |

已验证 STM32 状态帧示例：

```text
02 CA 07 00 00 00 00 00 1E 01 00 00 02 00 00 00
00 00 00 00 00 00 00 00 00 00 00 00 00 1A 0B 04
```

该帧表示温度 30℃、负载均关闭，校验通过。双向链路已通过照明和吹风动作闭环；其他负载必须分别保留真实回执后才能计为已验证。

## 安全约束

- `DX_ENABLE_UART_BRIDGE` 必须保持为 `0`。
- `DX_ENABLE_PCF8574` 必须保持为 `0`。
- 已连接 `C3 GPIO18 → STM32 WIFI_RX`，并保留原有共地和 `STM32 WIFI_TX → C3 GPIO19`；改线仍必须断电操作。
- 本地开发配置的 `DX_STM32_CONTROL_STAGE` 为 `3`，仅供有人值守手动验证协议支持的负载；常规云试点及配网构建固定为 `0`（只接收）。单独的云端联调构建固定为 `2`，白名单接受照明、吹风、换气、摆叶开关，以及关闭取暖、关闭除湿、停止负载；取暖/除湿开启和定时仍被拒绝。以上均不代表取暖和热安全已验收。
- `DX_ENABLE_NTC_CONTROL` 必须保持为 `0`，直到NTC参数、标定和过温保护测试全部完成。
- 音频只允许由研发人员显式点击播放，功放上电默认关闭，使用受限音量。
- 取暖等危险负载不得加入自动批量测试。

## 开发环境

- ESP-IDF v5.3.2：`D:\Espressif\frameworks\esp-idf-v5.3.2`
- 立创实战派 ESP32-C3 音频板：COM5
- ESP32-C3 SuperMini HW-466AB：历史串口 COM3
- 固件目录：`D:\workspace\Dongxin\firmware`

## 构建和烧录

在 PowerShell 中执行：

```powershell
Set-Location D:\workspace\Dongxin\firmware
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\build-and-flash.ps1
```

立创板命令：

```powershell
.\build-and-flash.ps1 -Action lichuang-build
.\build-and-flash.ps1 -Action lichuang-flash-monitor -Port COM5
```

云试点与配网只编译入口：

```powershell
.\build-and-flash.ps1 -Action lichuang-cloud-build
.\build-and-flash.ps1 -Action lichuang-provision-build
```

上述两个命令均不连接串口。云试点读取忽略入库的私有 `main/device_provisioning.h`，每机使用独立云端凭据；配网构建额外要求独立的 `DX_WIFI_SETUP_PASSWORD`。手机配网及墙面板长按事件见[样机Wi-Fi配网与墙面板触发协议](../docs/样机Wi-Fi配网与墙面板触发协议%20V0.1.md)。配网代码尚未烧录到当前样机，隔离编译检查使用的虚构凭据产物禁止烧录。

云端设备联调另有显式构建入口：

```powershell
.\build-and-flash.ps1 -Action lichuang-cloud-diagnostic-build
```

该构建使用独立目录，不会覆盖常规云试点固件。`1.1.2-cloud-voice-tls` 启用 STM32 串口发送，但白名单只接受照明、吹风、换气、摆叶开关、关闭取暖、关闭除湿和停止负载。关闭吹风、打开换气、打开摆叶前会读取 STM32 当前状态并检查风路；取暖/除湿开启和定时仍被拒绝。云试点使用 MQTT 注册、状态和命令通道，不再运行重复的 HTTP 命令轮询；TLS 缓冲按需分配以降低语音连接时的峰值占用。现场确认接线、负载状态和安全条件后，才可另行执行`-Action lichuang-cloud-diagnostic-build-flash -Port COM5`烧录并进行真实动作验证。命令结果以STM32状态回帧为准，不能把云端“已下发”当作负载执行成功。

当前样机的语音/受限控制与手机配网可用同一个**只编译**入口验证：

```powershell
.\build-and-flash.ps1 -Action lichuang-cloud-diagnostic-provision-build
```

此镜像版本为 `1.1.7-cloud-voice-provision`。它优先使用 NVS 中已经保存的家庭网络；若没有保存网络，则忽略私有配置里的旧测试 SSID，自动开启 10 分钟、每机独立口令保护的 `DX-SETUP-xxxxxx` 热点。换网仍须由 STM32 的 `0xD1` 本地长按事件开启；普通断网不会自动开放热点。已保存的网络、设备身份不会被普通构建覆盖。配网口令仅保存在忽略入库的私有头文件中，不在日志显示。当前仅完成构建，尚未烧录或完成手机实测；烧录会使未保存家庭网络的样机暂时离线，必须由在场人员完成配网。

微信小程序 BLE 配网另有独立的**只编译**入口：

```powershell
.\build-and-flash.ps1 -Action lichuang-cloud-diagnostic-ble-build
```

该入口在单独构建目录启用 NimBLE、`protocomm_ble` 和 Security1，复用现有的每机独立配网口令、10 分钟窗口、Wi-Fi 候选连接与失败回退；不改变 STM32 受限控制白名单。当前只取得本地编译产物，未烧录、未验证 BLE 广播、微信 GATT、Wi-Fi/音频并行或真实家庭网络；不能把编译通过写成配网成功。协议和待测条件见[微信小程序近场配网技术方案](../docs/微信小程序近场配网技术方案%20V0.1.md)。旧的[BLE 本地控制终端协议](../docs/ESP32-C3与BLE本地控制终端协议%20V1.0.md)属于 C3 单主控历史预研，其 UUID 和职责划分不适用于本镜像。

传感器扩展另用 `0xD2` 表示人感边沿，与配网 `0xD1` 分开。C3 只在有效帧和已有基线下上报进入/离开事件，设备未校时或断线时不发送旧问候；无效/超时传感器读数上报为未知。不能把扫码打开 SoftAP 配网页面视为生产小程序 BLE 配网已验证。

串口监视器按 `Ctrl+]` 退出。烧录和播放均须由研发人员主动发起；网页不得在刷新、启动或设备上线时自动执行。

## 下一步顺序

1. 由研发人员手动完成在线语音和剩余样机功能验收，代码不自动播放或自动触发真实负载。
2. 取得产品知识资料后执行合同数据集，并从研发中心导出原始记录。
3. 在现有CI1302接线基础上，验证STM32事件转发、单一唤醒入口、固定命令优先和在线兜底时序。
4. 云试点使用现有ECS、HTTPS/MQTTS、每机独立密钥和受限运维入口；当前设备业务仍使用有数量限制的JSON存储，不把RDS或Redis作为本轮前置条件。由研发人员在场完成配网及真实Wi-Fi语音验证后再记录结果。

默认本地开发固件版本：`1.1.0-online-voice`；云端诊断配网构建版本由 `app_config.h` 单独选择。版本号不代表样机已烧录。

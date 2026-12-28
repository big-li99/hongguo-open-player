# iOS 原生版本开发交接文档（Phase A → 本地 Mac Phase B）

更新日期：2026-12-28  
当前分支：`feat/ios-core`（基于 `main` 提交 `3d7adac` 创建，已推送至 `origin/feat/ios-core`）

---

## 1. 已确认的产品与技术方案（设计共识）

经过四轮需求对齐，iOS 版本首期方案已全部敲定：

| 维度 | 最终决策 |
| --- | --- |
| **产品形态与架构** | 独立原生 iOS App（**SwiftUI + AVPlayer**），完全脱离电脑/服务端运行；在当前仓库 `ios/` 目录与桌面端共仓维护（GPL-3.0-only） |
| **设备与系统** | iPhone 竖屏为核心、兼顾 iPad 基础适配，最低系统 **iOS 16.0** |
| **应用标识与图标** | Bundle ID：`com.bigli99.hongguo.openplayer`；显示名：「红果开源播放器」；复用 `src/client/assets/app-icon.png` 生成全套 iOS AppIcon |
| **核心协议与解密层** | 纯 Swift Package（`ios/Packages/HongguoCore`）1:1 移植 Node 核心层，与桌面端共享黄金测试向量保证字节级一致 |
| **媒体本地桥接** | `Network.framework` 的 `NWListener` 监听 `127.0.0.1` 随机端口 + 一次性会话 Token，支持标准 HTTP `206 Partial Content` Range 流式边下边解，并在不支持 Range 时回退并发分片整集解密 |
| **ByteVC2 策略（首期）** | 不打包 FFmpeg；优先强制选取 iOS 硬解兼容的 `hvc1`（HEVC）/ `avc1`（H.264）片源及备选通道；遇纯 ByteVC2 片源时返回 `AppSourceError.unsupportedByteVC2` 并清晰提示 |
| **播放页交互** | 沉浸式全屏 9:16 上下滑切集（仿红果/抖音），遇横屏 16:9 视频支持旋转全屏；底部半屏面板提供分组选集与系列全季切换；**下一集静默预加载 + 双槽 Standby 秒切** |
| **手势与弹幕** | 防误触手势：上下滑切集、单击显隐控件、双击暂停/播放、长按 2x 倍速、左右滑动画面快进/快退（**刻意不做亮度/音量上下滑**避免与切集冲突）；控制栏含倍速（0.75x–3.0x）、适应/铺满、自动连播、弹幕设置（开关/行数/速度/透明度） |
| **主题与导航** | 默认深色影院主题（可选跟随系统）+ 底部 4 Tab：**剧场**（推荐/分类）、**搜索**（含最近 10 条记录）、**书架**（本地历史与收藏）、**设置**（设备诊断/一键换设备 ID/偏好/JSON 导入导出/日志与清缓存） |
| **数据持久化** | 与桌面端 `user_data.json` 兼容的原子 JSON 持久化（含 `.bak` 备份与墓碑 `deletedHistory`）+ 设置页 JSON 导入/导出；匿名设备身份与作用域 Cookie 存 **iOS Keychain** |
| **工程与 CI/发版** | `XcodeGen` + SwiftPM；`.github/workflows/ios-ci.yml` 在 `macos-26` 自动跑 `swift test` 与 iOS SDK 编译校验；Phase B 完成后在 `.github/workflows/build-release.yml` 追加无签名 `.ipa` 随版发布 |
| **首期明确延后（二期+）** | 剧星榜/演员主页、红果扫码登录与云端双向同步、系统画中画 PiP、锁屏/控制中心与后台音频续播、蜂窝预加载保护、ByteVC2 软解（XCFramework） |

---

## 2. Phase A 已完成交付物清单

已在分支 `feat/ios-core` 上完整落地核心库、黄金测试向量与 CI 骨架：

### 2.1 跨语言黄金测试向量生成脚本与夹具
- `scripts/generate-ios-golden-vectors.js`：调用桌面端真实 Node 核心算法生成确定性测试向量，并将官方 `test/fixtures/v5/*.json` 同步到 Swift 测试资源目录。
- `ios/Packages/HongguoCore/Tests/HongguoCoreTests/Fixtures/`：
  - `golden-vectors.json`（SM3 5 组向量、Simon 64/128、Argus/Ladon、V5 空体 GET、弹幕签名、Spade-A 密钥与加密 URL、3 种 CENC-MP4 加密与解密样本）
  - `signing-v5-carrier.json`、`signing-v5-f13.json`、`signing-v5-playback-envelope.json`

### 2.2 纯 Swift 核心包 `ios/Packages/HongguoCore`（零第三方依赖）
- `Package.swift`（`.iOS(.v16), .macOS(.v13)`，支持在 Mac 直接 `swift test` 与编译 iOS arm64 SDK）
- **加密与签名层** `Sources/HongguoCore/Crypto/`：
  - `SM3.swift`：国密 SM3（对齐 `sm3.js`）
  - `CryptoPrimitives.swift`：MD5 / SHA256 / SHA512 / AES-128-CBC / AES-128-CTR（CommonCrypto Big-Endian Counter）/ RFC 1952 GZIP（`Compression` 框架 raw deflate + CRC32）/ 字节序与 ASCII-only URL 编码
  - `ProtobufWire.swift`：V5/V3 zigzag + varint 编码器与 `ArgusProtoBuf` 32-bit 编码器
  - `Argus.swift`：`SimonCipher`、`LadonCipher`、`ArgusSigner`、`PlayerSigner`（对齐 `argus.js`）
  - `V5Sign.swift`：`hashF13V5`、`AesV3V5`、`medusaV5`、`heliosV5`、`signPlaybackV5`（对齐 `v5-sign.js`，含 `field 21 = 369` 与空体 `MD5("")`）
  - `V3Sign.swift`：`hashF13`、`xGorgon`、`AesV3`、`helios`、`buildMedusa`（对齐 `app-source.js` 目录与搜索签名）
  - `DanmakuSign.swift`：`commentXGorgon`、`commentLadon`、`commentArgus`、`signCommentHeaders`（对齐 `danmaku-sign.js`）
  - `SpadeA.swift`：`deriveContentKey`、`decryptSpadeURL`
- **媒体解密与本地桥接层** `Sources/HongguoCore/Media/`：
  - `WebMediaGuard.swift`：公网 URL 校验、可信域名白名单与 HTTPS 域名守卫
  - `CENCMP4Decryptor.swift`：MP4 Box 递归解析、CENC Track 提取、`moov` 重建（剥离 `sinf`/`senc` 还原 `hvc1`/`avc1`/`mp4a` 并前置 `moov` 修正 `stco`/`co64`）、全量解密与流式分片原地解密
  - `RangeMediaSource.swift`：64KB 头部探测 + 尾部 `moov` 一次拉取 + 512KB 双路滑动窗口预读 + 备用 CDN 容灾 + `HostMetricsTracker` EWMA 评分 + 并发分片全集解密回退
  - `LoopbackMediaServer.swift`：基于 `NWListener` 的 `127.0.0.1` 随机端口 HTTP/1.1 媒体服务，带会话 Token 校验、RFC 7233 `Range`（含 AVPlayer `bytes=0-1` 探测、`206 Partial Content`、`416`、`403`）、取消传播与 `ensureRunning()` 恢复
- **设备会话与本地存储层**：
  - `Device/DeviceSession.swift`：`ScopedCookieJar`（域名/路径/过期作用域匹配、排除 `ttreq`、`Max-Age` 绝对过期）
  - `Device/PlaybackDeviceManager.swift`：匿名设备注册（`ttEncrypt` + GZIP + SHA512 + AES-CBC）、轮换、基准设备兜底、会话诊断及 `KeychainDeviceStore`
  - `Storage/UserStore.swift`：与桌面端 `user_data.json` 兼容的原子持久化（`.tmp` + `.bak`）、墓碑 `deletedHistory`、历史/收藏/搜索历史/偏好管理及 JSON 导入/导出（支持合并导入）
  - `Logging/CoreLogger.swift`：线程安全环形缓冲日志 + `OSLog` + 文本导出
- **业务接口与门面层** `Sources/HongguoCore/API/` & `Models/`：
  - `Models/DramaModels.swift`：全套 `Sendable`/`Codable` 领域模型
  - `API/AppSourceClient.swift`：Medusa v5 剧集详情与播放取流（multi → single → shortplay → GET `video_tab` 空体兜底 → 基准设备兜底 + 60 秒空响应冷却；自动优选 iOS 硬解 HEVC/H.264）
  - `API/DiscoveryClients.swift`：`CatalogClient`（榜单与分类/题材游标翻页）、`RecommendClient`（官方匿名推荐流 + 首屏自动补足）、`SearchClient`（Web 优先 + App 签名搜索回退 + `SearchRelevance`）
  - `API/DanmakuClient.swift`：官方分时弹幕分页抓取、去重、颜色/模式归一化与缓存
  - `API/SeriesSeasonAggregator.swift`：中/阿拉伯数字季号解析与多季严格升序聚合
  - `API/HongguoService.swift`：统一高阶门面（含 `prepareStream`、`preloadEpisode` 双槽预加载、`fetchRelatedSeasons`、`rotateDevice`、`handleEnterForeground`）

### 2.3 单元测试与 GitHub Actions CI
- `Tests/HongguoCoreTests/CryptoAndSigningTests.swift`
- `Tests/HongguoCoreTests/MediaAndServerTests.swift`
- `Tests/HongguoCoreTests/DeviceStoreAndParserTests.swift`
- `.github/workflows/ios-ci.yml`（在 `macos-26` 上执行 `swift test --parallel` + `xcodebuild build -scheme HongguoCore -destination 'generic/platform=iOS' CODE_SIGNING_ALLOWED=NO`）

---

## 3. 本地 Mac 接手步骤（第一步先跑通 Phase A 验证）

在本地 Mac 上执行：

```bash
git fetch origin
git checkout feat/ios-core
git pull origin feat/ios-core

# 1. 运行 HongguoCore 全部单元测试（含黄金向量与 127.0.0.1 HTTP 206 回环服务测试）
cd ios/Packages/HongguoCore
swift test --parallel

# 2. 验证真实 iOS arm64 SDK 编译通过
xcodebuild build \
  -scheme HongguoCore \
  -destination 'generic/platform=iOS' \
  CODE_SIGNING_ALLOWED=NO
```

> 若后续修改了桌面端 Node 签名/解密代码，可在仓库根目录执行 `node scripts/generate-ios-golden-vectors.js` 重新生成黄金向量并重跑 `swift test`。  
> 远程 CI 首次运行记录：`https://github.com/big-li99/hongguo-open-player/actions/runs/52308293087`（如 CI 报编译或测试细节问题，可优先在本地 Mac 修复并推回 `feat/ios-core`）。

---

## 4. Phase B 实施蓝图（本地 Mac 接着做）

Phase A 绿灯后，直接在 `feat/ios-core`（或基于它切 `feat/ios-app`）推进 Phase B：

### 4.1 工程配置与图标（XcodeGen）
- 安装 `xcodegen`（`brew install xcodegen`），新增 `ios/project.yml`：
  - Target：`HongguoPlayer`（iOS Application，Deployment Target `16.0`，`PRODUCT_BUNDLE_IDENTIFIER: com.bigli99.hongguo.openplayer`，`CFBundleDisplayName: 红果开源播放器`）
  - 本地依赖：`Packages/HongguoCore`
  - **关键 `Info.plist` 配置**：
    - `NSAppTransportSecurity` → `NSAllowsLocalNetworking = true`（**必须配置**，否则 ATS 会阻止 `AVPlayer` 访问 `http://127.0.0.1:<port>/stream/...`）
    - 支持竖屏 + 横屏（用于横屏 16:9 剧集全屏旋转）
- 新增图标生成脚本（如 `scripts/build-ios-icons.sh`），基于 `src/client/assets/app-icon.png` 使用 `sips` 生成 `ios/HongguoPlayer/Resources/Assets.xcassets/AppIcon.appiconset/`。

### 4.2 SwiftUI 应用结构建议（`ios/HongguoPlayer/`）
- `App/HongguoPlayerApp.swift` & `App/AppEnvironment.swift`
  - 启动时配置 `AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback)`（确保静音键开启时看剧仍有声）
  - 监听 `scenePhase`，回到 `.active` 时调用 `await service.handleEnterForeground()` 保证 `LoopbackMediaServer` 监听存活
  - 全局深色主题控制（默认 `.dark`，支持设置页切换跟随系统）
- **4 个主 Tab 页面** `Features/`:
  1. `Theater/TheaterView.swift`：顶部切换「推荐」与分类/榜单（`CatalogCategory.allCases`）、题材筛选条（`GenreOption`）、双列/iPad 自适应海报网格 + 触底加载更多
  2. `Search/SearchView.swift`：搜索框 + 最近 10 条搜索标签（单条删除/清空）+ 结果列表（接入 `SearchClient`）
  3. `Bookshelf/BookshelfView.swift`：分段切换「观看历史」（显示看到第几集与精确秒数、左滑删除触发墓碑、一键续播）与「我的收藏」
  4. `Settings/SettingsView.swift`：
     - 匿名设备信息诊断（`device_id`、`iid`、Cookie 数量、失败次数）+「生成新设备 ID」（`service.rotateDevice()`）
     - 播放与弹幕默认偏好（默认倍速、画幅、自动连播、主题）
     - 数据迁移：`ShareLink` / `fileExporter` 导出 `user_data.json`，`fileImporter` 导入桌面端或备份的 `user_data.json`（合并/覆盖可选）
     - 清理缓存与运行日志查看/复制（`CoreLogger.shared.exportText()`）
- **沉浸式双槽播放器** `Features/Player/`:
  - `DualSlotPlayerController.swift`（`@MainActor ObservableObject`）：
    - 维护 `activePlayer` 与 `standbyPlayer` 两个 `AVPlayer` 实例
    - 当前集起播后调用 `service.preloadEpisode(vid: nextEp.vid, followingVids: ...)`，并提前把 `PreparedStream.localURL` 挂到 `standbyPlayer` 的 `AVPlayerItem` 缓冲首帧
    - 上滑下一集或自动连播结束时直接交换槽位，实现零黑屏秒切
    - 定时（每 5 秒）及切集/退后台时写入 `userStore.updateProgress(...)`
    - 遇到 `AppSourceError.unsupportedByteVC2` 时展示清晰降级提示与“跳至下一集”按钮
  - `ImmersivePlayerView.swift`：
    - 全屏 9:16 竖屏铺满，手势分层：垂直滑动切集、单击显隐 HUD、双击暂停/播放、长按 2x 倍速、水平滑动快进/快退（带中央时间指示器）
    - 顶部栏：返回、剧名 + 当前集号、系列全季入口按钮（当 `relatedSeasons.count > 1` 高亮）
    - 底部控制栏：进度条、倍速（0.75x–3.0x）、适应/铺满、自动连播开关、弹幕开关与设置、选集按钮
    - 底部半屏 Sheet：`EpisodePickerSheet`（按 30 集分组网格 + 已看标记 + 切换到「系列全季」列表）
  - `DanmakuOverlayView.swift`：
    - 基于 `TimelineView` / `CADisplayLink` 的轻量弹幕轨道渲染器（按 `danmakuRows` 1/3/5 行、速度 slow/medium/fast、透明度 0.1–1.0 渲染，暂停/Seek 时同步冻结或重置）

### 4.3 打包无签名 `.ipa` 与接入 Release 流水线
- 在 `.github/workflows/ios-ci.yml` 中增加：
  1. `brew install xcodegen` → `cd ios && xcodegen generate`
  2. `xcodebuild build -project ios/HongguoPlayer.xcodeproj -scheme HongguoPlayer -configuration Release -destination 'generic/platform=iOS' CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO CODE_SIGN_IDENTITY="" CONFIGURATION_BUILD_DIR=build/ios`
  3. 组装无签名 `.ipa`：`mkdir -p Payload && cp -R build/ios/红果开源播放器.app Payload/ && zip -r hongguo-open-player-ios-unsigned.ipa Payload`
- Phase B 稳定后，将无签名 `.ipa` 构建 Job 同步接入 `.github/workflows/build-release.yml` 随版本一同发布。

---

## 5. 注意事项与踩坑提醒

1. **不要直接向 `main` 推送未就绪代码**：推送到 `main` 会自动触发 `.github/workflows/build-release.yml` 并自动升版本发桌面 Release；iOS 开发请全程在 `feat/ios-*` 分支进行，通过 PR 合并。
2. **ATS 本地回环限制**：务必在 `Info.plist` 设置 `NSAllowsLocalNetworking = YES`，否则 `AVPlayer` 请求 `http://127.0.0.1:<port>/...` 会直接报 `-1022` 错误。
3. **真机与模拟器验证重点**：
   - 真机上测试 App 切后台超过 30 秒再切回前台，`NWListener` 端口可能被系统挂起，需验证 `handleEnterForeground()` 重启后继续播放或自动重载当前进度。
   - 测试含 CENC 加密的 1080p HEVC 剧集（第 5 集以后常见）起播速度、Seek 拖动（检验 `206` 与 AES-CTR 块内偏移）、连续上下滑切集内存占用。
4. **桌面端代码零侵入**：目前 `src/` 下桌面端代码未做任何改动；仅新增了 `scripts/generate-ios-golden-vectors.js`、`ios/` 与 `.github/workflows/ios-ci.yml`。

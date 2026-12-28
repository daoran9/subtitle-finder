# Android 版构建说明

Android 版基于 Capacitor 3 和 `capacitor-nodejs`。前端仍使用 `public/`，服务端由 `scripts/sync-mobile-nodejs.mjs` 打包成 Node 12.19 可运行的 `server-alt.cjs`。

## 本机依赖

- JDK 11：建议放在非 C 盘目录，例如 `E:\Java\jdk-11`
- Android SDK：建议放在非 C 盘目录，例如 `E:\Android\Sdk`
- Gradle 缓存：建议放在仓库内的 `.gradle-cache`
- Wrapper 固定为 Gradle 7.0 `bin` 发行包，并验证官方 SHA-256。与同版本 `all` 包使用相同构建运行时，仅省去文档和源码下载。

本项目不要求把 SDK 或 Gradle 缓存放到 C 盘。

## 构建流程

先同步移动端 Node 服务和 Capacitor 资源：

```powershell
npm run sync:android
```

再构建 APK。

调试包：

```powershell
$env:JAVA_HOME='E:\Java\jdk-11'
$env:ANDROID_SDK_ROOT='E:\Android\Sdk'
$env:ANDROID_HOME='E:\Android\Sdk'
$env:ANDROID_USER_HOME='E:\Android\.android'
$env:GRADLE_USER_HOME='<仓库根目录>\.gradle-cache'
$env:Path="$env:JAVA_HOME\bin;$env:ANDROID_SDK_ROOT\platform-tools;$env:ANDROID_SDK_ROOT\cmdline-tools\latest\bin;$env:Path"

cd <仓库根目录>\android
.\gradlew.bat assembleDebug
```

生成文件：

```text
android\app\build\outputs\apk\debug\app-debug.apk
```

正式发布包：

```powershell
npm run build:android:release
```

生成文件：

```text
android\app\build\outputs\apk\release\app-release.apk
```

## 发布签名

正式 APK 需要本地签名文件。签名文件和密码不要提交到仓库。

本项目读取：

```text
android\keystore.properties
android\keystores\subtitle-finder-release.jks
```

仓库只保留 `android\keystore.properties.example`，真实 `keystore.properties` 和 `keystores` 目录已被忽略。

## 兼容范围

- Android 5.1 及以上。
- 包内包含 `armeabi-v7a`、`arm64-v8a`、`x86`、`x86_64` 原生库。
- 手机需要允许安装未知来源应用。
- 搜索、预览、下载依赖网络访问字幕源。
- 扫描本地视频时，在系统选择器中授权视频文件夹。单份和多选下载默认保存到各视频所在的子目录。
- 单选视频时，应用会尝试复用已有目录授权。只有读取权限时，首次下载需授权保存目录。取消授权不会写入文件。
- 目录访问使用 Android Storage Access Framework，不申请全盘存储权限。

## 本机测试注意

debug 包和 release 包签名不同，不能互相覆盖安装。

如果手机已经安装过 debug 包，再测试 release 包，需要先卸载旧包。卸载会清掉应用数据，但已经保存到用户目录里的字幕文件不会随应用一起删除。

## 自动监测

通过系统目录选择器授权长期读写。应用回到前台时检查本地目录，前台默认每 15 分钟复查（可设 1–1440 分钟）。切到后台停止安排新检查，已发出的保存可能完成。没有常驻服务。授权失效时需恢复授权或重选目录。

原生层按目录读取文件名、文档 ID、大小和修改时间，手动扫描和监测每个目录都只传一次字幕列表。批次快照只保存各视频实际匹配到的字幕名。清单保存在独立的应用私有偏好中。没有可用大小的文件不会自动下载。移动导致文档 ID 改变时，只在非零大小和修改时间唯一对应时关联旧记录。文件提供方返回的元数据可能不足以识别移动或区分同大小、同时间的替换文件。

## 本地字幕库

字幕库通过系统目录选择器取得持续读取授权。保存副本时沿用单独选择的输出目录授权。移除库时清除登记，不撤销其他功能可能共用的系统授权。

原生插件按目录查询文档元数据，向内置 Node 服务分块传送索引。WebView 只转发读取请求，原生端按已登记的文档标识读取候选。启动、返回前台和手动刷新都会重新枚举，未变化的条目复用匹配信息。提供方没有可靠修改时间时，后续读取还会比较先前读到的内容摘要。文件变化后需要重新搜索。

预览可对 SRT、VTT、ASS 和 SSA 的时间码做整体偏移。Windows 自动音频校时引擎未移植到 Android。

## 当前限制

- Android 版依赖系统文件夹授权。不同手机文件管理器界面可能不同。
- 调试 APK 使用调试签名，不适合直接给普通用户安装。
- `capacitor-nodejs` 内置 Node 12.19，所以服务端要先打包成 `public\nodejs\server-alt.cjs`。

## 115 字幕库

通过 115 文件浏览器添加字幕来源，和系统目录选择器添加的本地库分开管理。记住登录时，使用本机密钥保护当前账号的索引。建库期间建议保持应用在前台，进程被系统终止后可从已保存的断点继续。详见 [115 字幕库](115.md)。

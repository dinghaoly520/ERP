// apps/bid-portal/src/lib/__tests__/site-camera-grid-video.test.ts
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
// @ts-expect-error Node 原生 --test 的 ESM 解析需要显式 .ts 扩展；tsc（bundler 分辨）不接受——压此行（须单行 import：指令只作用于下一行）
import { stripComments } from './helpers/strip-comments.ts';

/**
 * 现场画面网格的真视频内核（spec §12.3，2026-12-30 用户裁定）。
 *
 * 钉四件事：
 * 1. 回退路径不丢——whepUrl 为 null 的机位仍走 0.2 秒快照轮询；轮询名单 = 无地址 ∪ 连接失败，
 *    连接失败逐格上报、只影响本格（其余格不受影响、页面不空白）。
 * 2. 真视频元素与标准客户端流程——每机一个 <video muted playsInline autoPlay>（默认静音）、
 *    双轨 recvonly、SDP POST 应答；ontrack 挂 e.streams[0]。
 * 3. 60 秒复验——定时重取 view 的定时器存在、随清理卸掉；重连只看地址（依赖数组只有地址与本格轮次，
 *    60 秒拿到同一地址不得打断画面）。
 * 4. 声音交互——默认静音、点画面开该路并静音其余（开新关旧）、悬停音量条（range 写 video.volume）。
 */
const gridPath = resolve(import.meta.dirname, '../../components/bid/site-camera-grid.tsx');
const grid = stripComments(readFileSync(gridPath, 'utf8'));

describe('现场画面网格 — 真视频内核（§12.3 回退/元素/复验）', () => {
  it('观看数据带 whepUrl（string | null）；快照轮询主路径仍在（img + 0.2 秒间隔）', () => {
    assert.match(grid, /whepUrl: string \| null \};/);
    assert.match(grid, /const POLL_MS = 200;/);
    assert.match(grid, /function SnapshotImg\(/);
    assert.match(grid, /snapshotSrc\(source, cameraId, quality, frame\)/);
    assert.match(grid, /quality="sub"/);
    assert.match(grid, /setInterval\(\(\) => fire\(camera\.id\), POLL_MS\)/);
  });

  it('whepUrl 为 null 的机位回退快照轮询：轮询名单 = 无地址 ∪ 连接失败', () => {
    assert.match(grid, /const pollCameras = useMemo\(\(\) => cameras\.filter\(c => !c\.whepUrl \|\| !!liveFailed\[c\.id\]\), \[cameras, liveFailed\]\);/);
    assert.match(grid, /pollCameras\.forEach\(\(camera, index\) => \{/);
  });

  it('连接失败静默回退且只影响本格：失败名单逐格上报（不提示技术细节）', () => {
    assert.match(grid, /setLiveFailed\(prev => \(prev\[id\] \? prev : \{ \.\.\.prev, \[id\]: true \}\)\)/);
    assert.match(grid, /if \(!res\.ok\) throw new Error\('桥不可达'\);/);
  });

  it('真视频元素：默认静音、行内播放、自动播放', () => {
    assert.match(grid, /muted\s+playsInline\s+autoPlay/);
    assert.ok((grid.match(/muted\s+playsInline\s+autoPlay/g) ?? []).length >= 2, '卡片与放大层各一个真视频元素');
  });

  it('标准客户端流程：双轨 recvonly + ontrack 挂流 + SDP POST 应答', () => {
    assert.match(grid, /pc\.addTransceiver\('video', \{ direction: 'recvonly' \}\);/);
    assert.match(grid, /pc\.addTransceiver\('audio', \{ direction: 'recvonly' \}\);/);
    assert.match(grid, /pc\.ontrack = \(e\) => \{/);
    assert.match(grid, /video\.srcObject = e\.streams\[0\];/);
    assert.match(grid, /fetch\(whepUrl, \{ method: 'POST', headers: \{ 'Content-Type': 'application\/sdp' \}, body: offer\.sdp! \}\)/);
    assert.match(grid, /setRemoteDescription\(\{ type: 'answer', sdp: await res\.text\(\) \}\)/);
  });
});

describe('现场画面网格 — 60 秒复验与页签可见性', () => {
  it('60 秒定时重取 view（复验状态、拿新地址），定时器随换通道/卸载清理', () => {
    assert.match(grid, /const VIEW_REFRESH_MS = 60_000;/);
    assert.match(grid, /\}, VIEW_REFRESH_MS\);/);
    assert.match(grid, /clearInterval\(timer\);/);
  });

  it('地址没变不打断画面：连接的依赖只有地址与本格轮次（复验换新地址才重连；失败格另带 retryToken——复验时强制重试一次）', () => {
    assert.match(grid, /\}, \[whepUrl, camera\.id, epoch, retryToken, onStream, onLiveFail, onLiveReady\]\);/);
  });

  it('页签不可见断开全部连接、回前台重连、卸载清理', () => {
    assert.match(grid, /pc\?\.close\(\);/);
    assert.match(grid, /setEpoch\(e => e \+ 1\)/);
    assert.match(grid, /visibilitychange/);
  });
});

describe('现场画面网格 — 声音交互与放大遮罩', () => {
  it('默认静音；点画面开该路并静音其余（开新关旧）；悬停音量条写 video.volume', () => {
    assert.match(grid, /setAudioId\(prev => \(prev === id \? null : id\)\);/);
    assert.match(grid, /v\.muted = !soundOn \|\| soundSuppressed;/);
    assert.match(grid, /type="range"/);
    assert.match(grid, /aria-label=\{`\$\{name\} 音量`\}/);
  });

  it('放大遮罩：真视频全屏放同一画面，保留「高清抓图」（主画面一次性预览）', () => {
    assert.match(grid, /高清抓图/);
    assert.match(grid, /quality="main"/);
    assert.match(grid, /snapshotSrc\(source, camera\.id, 'main', grabTs\)/);
  });
});

describe('现场画面网格 — 连接中途失败与首帧窗口（fix round 1）', () => {
  it('ICE failed 即刻回退快照：挂 iceconnectionstatechange，failed 落失败名单并断开', () => {
    assert.match(grid, /pc\.oniceconnectionstatechange = \(\) => \{/);
    assert.match(grid, /pc\.iceConnectionState !== 'failed'/);
    assert.match(grid, /onLiveFail\(camera\.id\);\s*pc\.close\(\);/);
  });

  it('失败标记在首帧到达才摘除（onLoadedData），不再挂在 SDP 应答时刻', () => {
    assert.match(grid, /onLoadedData=\{\(\) => \{/);
    assert.match(grid, /onLoadedData=\{\(\) => \{[\s\S]*?onLiveReady\(camera\.id\);/);
    assert.doesNotMatch(grid, /setRemoteDescription\(\{ type: 'answer', sdp: await res\.text\(\) \}\);\s*if \(!closed\) onLiveReady\(camera\.id\);/);
  });

  it('首帧超时窗口（8 秒）未到也按失败回退；定时器随首帧到达/换连接/卸载清理', () => {
    assert.match(grid, /const FIRST_FRAME_TIMEOUT_MS = 8_000;/);
    assert.match(grid, /firstFrameTimerRef\.current = setTimeout\(/);
    assert.ok((grid.match(/clearTimeout\(firstFrameTimerRef\.current\);/g) ?? []).length >= 2, '首帧到达与 effect 清理各清一次');
  });
});

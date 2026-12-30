// 记忆实验室 · 无浏览器冒烟测试（jsdom + Canvas 桩 + requestAnimationFrame 队列）
// 运行：node tests/smoke-test.js
// 依赖：jsdom（npm i jsdom，或使用本机已安装的受管 jsdom）
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

let JSDOM;
let VirtualConsole;
try {
  ({ JSDOM, VirtualConsole } = require('jsdom'));
} catch (e) {
  // 没装 jsdom 时，退回环境变量指定的路径或本机 WorkBuddy 自带的 jsdom
  const fallback = process.env.JSDOM_PATH || path.join(os.homedir(), '.workbuddy', 'binaries', 'node', 'workspace', 'node_modules', 'jsdom');
  ({ JSDOM, VirtualConsole } = require(fallback));
}

const DIR = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(DIR, 'index.html'), 'utf8');

const results = [];
function check(name, cond, extra) {
  results.push((cond ? 'PASS  ' : 'FAIL  ') + name + (extra !== undefined ? '   [' + extra + ']' : ''));
}
const tick = (ms) => new Promise((r) => setTimeout(r, ms === undefined ? 25 : ms));

function createDom(initialStorage) {
  const errors = [];
  let drawCalls = 0;

  function makeCtx(canvas) {
    const noop = () => { drawCalls++; };
    const c = {
      canvas, fillStyle: '', strokeStyle: '', lineWidth: 1, font: '', textAlign: 'left',
      textBaseline: 'alphabetic', lineJoin: '', lineCap: '', globalAlpha: 1
    };
    [
      'setTransform', 'resetTransform', 'save', 'restore', 'clearRect', 'fillRect', 'strokeRect',
      'beginPath', 'closePath', 'moveTo', 'lineTo', 'arc', 'rect', 'stroke', 'fill', 'fillText',
      'strokeText', 'setLineDash', 'translate', 'rotate', 'scale', 'clip', 'quadraticCurveTo', 'bezierCurveTo'
    ].forEach((m) => { c[m] = noop; });
    c.measureText = () => ({ width: 10 });
    c.createLinearGradient = () => ({ addColorStop: noop });
    return c;
  }

  const rafQueue = [];
  const clock = { t: 0 };
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (e) => errors.push('jsdomError: ' + ((e && e.stack) || e)));

  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'http://localhost/',
    virtualConsole,
    beforeParse(win) {
      win.devicePixelRatio = 1;
      win.HTMLCanvasElement.prototype.getContext = function () {
        if (!this.__ctx) this.__ctx = makeCtx(this);
        return this.__ctx;
      };
      win.Element.prototype.getBoundingClientRect = function () {
        if (this.tagName === 'CANVAS') {
          return { x: 0, y: 0, left: 0, top: 0, right: 720, bottom: 360, width: 720, height: 360 };
        }
        return { x: 0, y: 0, left: 0, top: 0, right: 120, bottom: 30, width: 120, height: 30 };
      };
      win.HTMLElement.prototype.scrollIntoView = function () {};
      win.requestAnimationFrame = (cb) => { rafQueue.push(cb); return rafQueue.length; };
      win.cancelAnimationFrame = () => {};
      try {
        Object.defineProperty(win.performance, 'now', { value: () => clock.t, configurable: true });
      } catch (e) { /* 忽略：退回到 rAF 回调时间戳 */ }
      win.addEventListener('error', (e) => {
        errors.push('window.error: ' + ((e.error && e.error.stack) || e.message));
      });
      if (initialStorage) {
        try { win.localStorage.setItem('memory-lab-v1', initialStorage); } catch (e) { errors.push('storage init: ' + e.message); }
      }
    }
  });

  const win = dom.window;
  const doc = win.document;
  const $ = (sel) => doc.querySelector(sel);
  const $$ = (sel) => Array.from(doc.querySelectorAll(sel));

  function pump(frames) {
    let ran = 0;
    for (let i = 0; i < frames; i++) {
      const q = rafQueue.splice(0, rafQueue.length);
      if (!q.length) break;
      q.forEach((cb) => {
        clock.t += 16;
        try { cb(clock.t); } catch (e) { errors.push('rAF: ' + (e.stack || e)); }
      });
      ran++;
    }
    return ran;
  }

  const click = (el) => el.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
  const fire = (el, type) => el.dispatchEvent(new win.Event(type, { bubbles: true }));
  const key = (k, target) => (target || doc.body).dispatchEvent(new win.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));

  return { dom, win, doc, $, $$, errors, pump, click, fire, key, getDrawCalls: () => drawCalls };
}

(async function main() {
  /* ============ 1. 首次加载 ============ */
  const app = createDom();
  await tick();
  const { win, doc, $, $$, errors, pump, click, fire, key } = app;

  check('页面加载并完成初始化', !!win.MemoryLab && $('#kpiCurrent').textContent !== '—', $('#kpiCurrent').textContent);
  pump(80);
  check('加载后无 JS 错误', errors.length === 0, errors.join(' | ') || '0 errors');
  check('Canvas 有绘制动作', app.getDrawCalls() > 100, app.getDrawCalls() + ' 次调用');

  /* ============ 2. 静态结构：id 唯一、JS 引用的 id 都存在 ============ */
  const htmlIds = Array.from(html.matchAll(/\bid="([A-Za-z0-9_-]+)"/g)).map((m) => m[1]);
  const dupIds = htmlIds.filter((id, i) => htmlIds.indexOf(id) !== i);
  check('HTML 中没有重复 id', dupIds.length === 0, dupIds.join(',') || 'ok');

  const jsCode = html.slice(html.indexOf('<script>'));
  const refIds = new Set();
  for (const m of jsCode.matchAll(/\$\('#([A-Za-z0-9_-]+)'\)/g)) refIds.add(m[1]);
  for (const m of jsCode.matchAll(/getElementById\('([A-Za-z0-9_-]+)'\)/g)) refIds.add(m[1]);
  const missingIds = Array.from(refIds).filter((id) => !doc.getElementById(id));
  check('JS 引用的元素 id 全部存在', missingIds.length === 0, missingIds.join(',') || refIds.size + ' ids checked');

  /* ============ 3. 遗忘曲线：默认状态与参数联动 ============ */
  check('默认方案为「推荐 4 次」', $('[data-key="1,3,7,15"]').getAttribute('aria-pressed') === 'true');
  check('默认 4 个复习日标签', $$('#reviewChips .day-chip').length === 4, $$('#reviewChips .day-chip').length);
  check('默认 KPI 是百分比', /%$/.test($('#kpiCurrent').textContent) && /%$/.test($('#kpiBaseline').textContent), $('#kpiCurrent').textContent + ' / ' + $('#kpiBaseline').textContent);
  const curve0 = win.MemoryLab.getCurve();
  check('模型：4 次复习显著提高 30 天保留率', curve0.d30 > 0.9 * curve0.baseline30 && curve0.d30 > 0.5, 'd30=' + (curve0.d30 * 100).toFixed(1) + '% base=' + (curve0.baseline30 * 100).toFixed(4) + '%');
  check('摘要文案包含复习次数与提升', $('#curveSummary').textContent.includes('4 次复习') && $('#curveSummary').textContent.includes('提升'), $('#curveSummary').textContent.slice(0, 40) + '…');

  click($('[data-key=""]'));
  pump(80);
  const curveNone = win.MemoryLab.getCurve();
  check('切到「不复习」：复习计划清空', curveNone.reviews.length === 0 && $$('#reviewChips .day-chip').length === 0);
  check('不复习时当前方案等于基线', Math.abs(curveNone.d30 - curveNone.baseline30) < 1e-12, curveNone.d30);
  check('不复习时提升显示 0.0 个点', $('#kpiGain').textContent.includes('0.0'), $('#kpiGain').textContent);
  check('不复习时摘要给出引导', $('#curveSummary').textContent.includes('没有安排复习'), $('#curveSummary').textContent.slice(0, 24) + '…');

  click($('[data-key="1,3,7"]'));
  pump(80);
  let curve = win.MemoryLab.getCurve();
  check('切到「间隔 3 次」：复习日为 1,3,7', curve.reviews.join(',') === '1,3,7', curve.reviews.join(','));
  const d30Three = curve.d30;
  click($('[data-key="1,3,7,15"]'));
  pump(80);
  curve = win.MemoryLab.getCurve();
  check('第 4 次复习继续带来增益（但递减）', curve.d30 > d30Three && (curve.d30 - d30Three) < (curve.d30 - curveNone.d30), '3次=' + (d30Three * 100).toFixed(1) + '% 4次=' + (curve.d30 * 100).toFixed(1) + '%');

  const kpiBefore = $('#kpiCurrent').textContent;
  const range = $('#s0Range');
  range.value = '4';
  fire(range, 'input');
  check('S0 滑块联动数值标签', $('#s0Value').textContent === '4.0 天', $('#s0Value').textContent);
  check('S0 变大后 30 天保留率上升', win.MemoryLab.getCurve().s0 === 4 && win.MemoryLab.getCurve().d30 > curve.d30, kpiBefore + ' -> ' + $('#kpiCurrent').textContent);

  // 添加 / 去重 / 越界 / 移除
  const dayInput = $('#reviewDayInput');
  dayInput.value = '10';
  click($('#addReviewBtn'));
  pump(80);
  check('输入第 10 天可加入复习', win.MemoryLab.getCurve().reviews.join(',') === '1,3,7,10,15' && $('#planHint').textContent.includes('已把第 10 天'), win.MemoryLab.getCurve().reviews.join(','));
  dayInput.value = '30';
  click($('#addReviewBtn'));
  check('第 30 天被拒绝（越界）', $('#planHint').textContent.includes('1–29') && win.MemoryLab.getCurve().reviews.length === 5, $('#planHint').textContent);
  dayInput.value = '1';
  click($('#addReviewBtn'));
  check('重复复习日被拒绝', $('#planHint').textContent.includes('已经在') && win.MemoryLab.getCurve().reviews.length === 5, $('#planHint').textContent);
  const firstChipBtn = $('#reviewChips .day-chip button');
  click(firstChipBtn);
  pump(80);
  check('点 × 可移除复习日', win.MemoryLab.getCurve().reviews.join(',') === '3,7,10,15', win.MemoryLab.getCurve().reviews.join(','));

  // 点击图表添加复习日：x = padL + (day/30) * (720 - 64)
  const canvas = $('#curveCanvas');
  const day20x = 46 + (20 / 30) * (720 - 46 - 18);
  canvas.dispatchEvent(new win.MouseEvent('click', { bubbles: true, clientX: day20x, clientY: 180 }));
  pump(80);
  check('点击图表第 20 天位置加入复习', win.MemoryLab.getCurve().reviews.includes(20), win.MemoryLab.getCurve().reviews.join(','));

  canvas.dispatchEvent(new win.MouseEvent('mousemove', { bubbles: true, clientX: day20x, clientY: 180 }));
  check('悬停图表显示提示框', !$('#chartTooltip').hidden && $('#chartTooltip').textContent.includes('第 20 天') && $('#chartTooltip').textContent.includes('%'), $('#chartTooltip').textContent);
  canvas.dispatchEvent(new win.MouseEvent('mouseleave', { bubbles: false }));
  check('鼠标移出后提示框隐藏', $('#chartTooltip').hidden);
  check('曲线交互全程无 JS 错误', errors.length === 0, errors.join(' | ') || '0 errors');

  /* ============ 4. 标签页切换 ============ */
  click($('#tab-cards'));
  check('切到「卡片闯关」：面板显隐正确', $('#panel-cards').hidden === false && $('#panel-curve').hidden === true && $('#panel-report').hidden === true);
  check('标签 aria-selected 同步', $('#tab-cards').getAttribute('aria-selected') === 'true' && $('#tab-curve').getAttribute('aria-selected') === 'false');

  /* ============ 5. 卡片闯关 ============ */
  const totalCards = win.MemoryLab.getState().order.length;
  check('内置卡片库共 16 张', totalCards === 16, totalCards);
  check('初始进度 0 / 16', $('#progressText').textContent.replace(/\s/g, '') === '0/16', $('#progressText').textContent);
  check('初始评分按钮全部禁用', $$('#ratingRow .grade').every((b) => b.disabled));
  check('首页卡片显示第一题', $('#cardFront').textContent.includes('信息熵'), $('#cardFront').textContent.slice(0, 20));

  click($('#flashcard'));
  check('点击卡片翻面并启用评分按钮', $('#flashcard').classList.contains('flipped') && $$('#ratingRow .grade').every((b) => !b.disabled));
  check('翻面后显示参考答案', $('#cardBack').textContent.length > 10 && $('#backLabel') === null);

  click($('[data-grade="2"]')); // 第 1 张：记得
  let st = win.MemoryLab.getState();
  check('「记得」：进度前进到 1 / 16', $('#progressText').textContent.replace(/\s/g, '') === '1/16', $('#progressText').textContent);
  check('「记得」：卡片升到 1 天后复习', st.cards.c01.stage === 1 && st.cards.c01.due > new Date().toISOString().slice(0, 10), st.cards.c01.stage + ' / ' + st.cards.c01.due);
  check('评分后自动翻回正面并锁定按钮', !$('#flashcard').classList.contains('flipped') && $$('#ratingRow .grade').every((b) => b.disabled));
  const todayStr = st.cards.c01.last;
  check('今日历史记录 1 次复习', st.history[todayStr] && st.history[todayStr].reviewed === 1 && st.history[todayStr].ok === 1, JSON.stringify(st.history));

  // 第 2 张：忘记 → 回到新卡并排到本轮队尾
  click($('#flashcard'));
  const secondFront = $('#cardFront').textContent;
  click($('[data-grade="0"]'));
  st = win.MemoryLab.getState();
  const secondId = Object.keys(st.cards).find((id) => st.cards[id].front === secondFront);
  check('「忘记」：卡片回到新卡且今天仍到期', st.cards[secondId].stage === 0 && st.cards[secondId].due <= todayStr && st.cards[secondId].lapses === 1, secondId + ' due=' + st.cards[secondId].due);
  check('「忘记」：本轮进度仍为 1 / 16', $('#progressText').textContent.replace(/\s/g, '') === '1/16', $('#progressText').textContent);

  // 剩余 14 张直接「记得」，最后一张应是刚才忘记的卡片
  for (let i = 0; i < 14; i++) {
    click($('#flashcard'));
    click($('[data-grade="2"]'));
  }
  check('14 张后进度 15 / 16 且队尾回到忘记的卡片', $('#progressText').textContent.replace(/\s/g, '') === '15/16' && $('#cardFront').textContent === secondFront, $('#progressText').textContent);
  click($('#flashcard'));
  click($('[data-grade="2"]'));
  st = win.MemoryLab.getState();
  check('本轮完成：显示完成态、隐藏卡片', $('#deckEmpty').hidden === false && $('#flashcard').hidden === true && $('#ratingRow').hidden === true);
  check('本轮完成：今日待复习归零', Number($('#hdrDue').textContent) === 0 && st.history[todayStr].reviewed === 17 && st.history[todayStr].ok === 16, 'reviewed=' + st.history[todayStr].reviewed + ' ok=' + st.history[todayStr].ok);
  check('忘记过的卡片第二次答对 → 升到 1 天后', st.cards[secondId].stage === 1, 'stage=' + st.cards[secondId].stage);
  check('完成文案显示本轮统计', $('#emptyTitle').textContent.includes('今日复习已清空') && $('#emptySub').textContent.includes('16 / 16'), $('#emptyTitle').textContent + ' | ' + $('#emptySub').textContent);

  // 自由练习 + 快捷键
  click($('#btnFreeDrill'));
  check('自由练习按钮重新开始一轮 16 张', $('#flashcard').hidden === false && $('#progressText').textContent.replace(/\s/g, '') === '0/16');
  key(' ');
  check('空格键翻面', $('#flashcard').classList.contains('flipped'));
  key('3');
  st = win.MemoryLab.getState();
  check('数字键 3 评分「记得」', $('#progressText').textContent.replace(/\s/g, '') === '1/16' && Object.values(st.cards).some((c) => c.id === 'c01' && c.stage === 2), 'c01 stage=' + st.cards.c01.stage);
  check('卡片键盘操作无错误', errors.length === 0, errors.join(' | ') || '0 errors');

  /* ============ 6. 添加自定义卡片 ============ */
  $('#newFront').value = '什么是 Bloom 过滤器？';
  $('#newBack').value = '一种用多个哈希函数和位数组判断元素「可能存在 / 一定不存在」的概率数据结构。';
  $('#newTag').value = '拓展';
  fire($('#addCardForm'), 'submit');
  st = win.MemoryLab.getState();
  check('添加卡片后卡片库变为 17 张', st.order.length === 17 && st.history[todayStr] !== undefined, st.order.length);
  check('新卡片加入本轮队列（进度分母 17）', $('#progressText').textContent.replace(/\s/g, '') === '1/17', $('#progressText').textContent);
  check('添加提示正确', $('#addCardHint').textContent.includes('已加入卡片库'), $('#addCardHint').textContent);

  $('#newFront').value = 'x';
  $('#newBack').value = 'y';
  fire($('#addCardForm'), 'submit');
  check('非法卡片被拒绝', win.MemoryLab.getState().order.length === 17 && $('#addCardHint').textContent.includes('至少'), $('#addCardHint').textContent);

  /* ============ 7. 学习报告 ============ */
  const savedBeforeReset = win.localStorage.getItem('memory-lab-v1');
  click($('#tab-report'));
  check('切到「学习报告」面板可见', $('#panel-report').hidden === false && $('#panel-cards').hidden === true);
  const rTotal = Number($('#repTotal').textContent);
  const rToday = Number($('#repToday').textContent);
  check('累计复习 / 今日复习 = 18 次', rTotal === 18 && rToday === 18, $('#repTotal').textContent + ' / ' + $('#repToday').textContent);
  check('连续打卡 1 天', $('#repStreak').textContent === '1', $('#repStreak').textContent);
  check('已掌握卡片 0 张（最高阶段 2）', $('#repMastered').textContent === '0', $('#repMastered').textContent);
  check('最近 7 天柱状图 7 根柱子', $$('#weekChart .bar-col').length === 7, $$('#weekChart .bar-col').length);
  const todayBar = $('#weekChart .bar-col.is-today');
  check('今天的柱子高亮且数值正确', !!todayBar && todayBar.textContent.includes('18'), todayBar && todayBar.textContent.trim().replace(/\s+/g, ' '));
  check('记忆阶梯 6 行且总数等于 17', $$('#stageLadder .ladder-row').length === 6 && $$('#stageLadder .ladder-count').reduce((n, el) => n + Number(el.textContent), 0) === 17, $$('#stageLadder .ladder-count').map((el) => el.textContent).join(','));
  check('卡片表格 17 行并包含自建卡片', $$('#cardTableBody tr').length === 17 && $('#cardTableBody').textContent.includes('Bloom 过滤器'), $$('#cardTableBody tr').length);
  check('表格里有已学习状态标签', $('#cardTableBody').textContent.includes('巩固中'));

  click($('#exportBtn'));
  await tick(10);
  check('导出按钮不报错（环境不支持时给出提示）', $('#toast').textContent.length > 0, $('#toast').textContent);

  // 清空数据：两次确认
  click($('#resetBtn'));
  check('第一次点清空只进入确认态', $('#resetBtn').textContent.includes('再点一次') && win.MemoryLab.getState().order.length === 17, $('#resetBtn').textContent);
  click($('#resetBtn'));
  st = win.MemoryLab.getState();
  check('第二次点清空后回到初始状态', st.order.length === 16 && Object.keys(st.history).length === 0 && Number($('#repTotal').textContent) === 0 && Number($('#hdrDue').textContent) === 16, 'cards=' + st.order.length + ' due=' + $('#hdrDue').textContent);
  check('清空后卡片面板回到 0 / 16', $('#progressText').textContent.replace(/\s/g, '') === '0/16', $('#progressText').textContent);
  check('所有交互无 JS 错误', errors.length === 0, errors.join(' | ') || '0 errors');

  /* ============ 8. 刷新后从 localStorage 恢复 ============ */
  const app2 = createDom(savedBeforeReset);
  await tick();
  app2.pump(80);
  const st2 = app2.win.MemoryLab.getState();
  check('刷新后从 localStorage 恢复 17 张卡片', st2.order.length === 17, st2.order.length);
  check('刷新后保留今日复习记录 18 次', Number(app2.$('#repTotal').textContent) === 18 && Number(app2.$('#hdrDue').textContent) === 1, 'total=' + app2.$('#repTotal').textContent + ' due=' + app2.$('#hdrDue').textContent);
  check('刷新后队列只剩 1 张到期的自建卡片', app2.$('#progressText').textContent.replace(/\s/g, '') === '0/1' && app2.$('#cardFront').textContent.includes('Bloom 过滤器'), app2.$('#cardFront').textContent.slice(0, 24));
  check('刷新恢复过程无 JS 错误', app2.errors.length === 0, app2.errors.join(' | ') || '0 errors');

  /* ============ 汇总 ============ */
  console.log(results.join('\n'));
  const failed = results.filter((r) => r.startsWith('FAIL'));
  console.log('\n' + (results.length - failed.length) + ' / ' + results.length + ' checks passed');
  if (failed.length) {
    console.log('\n失败项：');
    failed.forEach((f) => console.log('  ' + f));
    process.exit(1);
  }
})().catch((err) => {
  console.error('SMOKE TEST CRASHED:', err && err.stack || err);
  console.log(results.join('\n'));
  process.exit(2);
});

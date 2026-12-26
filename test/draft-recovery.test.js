'use strict';

// 移植自 ai-notes-server test/draft-recovery.test.js（bfbb88d）——local 版唯一差异：
// 草稿键空间不带多账号维度，uid 固定 'local'（public/app.js 的 DRAFT_UID）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const app = new vm.Script(fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8'));
const older = { noteId: 'n', title: '冲突标题', content: '旧内容', tags: ['甲'], at: 10 };
const newer = { noteId: 'n', title: '草稿标题', content: '最新内容', tags: ['乙'], at: 20 };
const savedNote = { id: 'n', title: '服务器标题', content: '服务器正文', tags: [], updatedAt: 1 };

function fixture() {
  // 用旧版本已经写入的两个键启动；刷新只重建页面，保留浏览器存储。
  const data = new Map([
    ['nsconflict:local:n', JSON.stringify(older)],
    ['nsdraft:local:n', JSON.stringify(newer)],
  ]);
  const env = { offline: true, conflict: false, full: false, server: { ...savedNote } };
  function openPage() {
    const inputs = new Map();
    const timers = new Map();
    let timerId = 0;
    const noop = () => {};
    const ctx = vm.createContext({
      document: { addEventListener: noop, querySelector(id) {
        if (!inputs.has(id)) inputs.set(id, { value: '' });
        return inputs.get(id);
      } },
      window: { addEventListener: noop },
      localStorage: {
        getItem: k => data.get(k) ?? null,
        setItem(k, v) { if (env.full) throw Error('storage full'); data.set(k, v); },
        removeItem: k => data.delete(k),
      },
      setTimeout(fn, ms) { timers.set(++timerId, { fn, ms }); return timerId; },
      clearTimeout: id => timers.delete(id),
      responses: [], noop, note: structuredClone(env.server),
      save: async (_, { body }) => {
        if (env.beforeSave) await env.beforeSave();
        if (env.offline) throw Error('offline');
        if (env.conflict) throw Object.assign(Error('conflict'), { status: 409, data: { serverNote: { ...env.server } } });
        env.server = { ...env.server, ...body, updatedAt: env.server.updatedAt + 1 };
        return { note: { ...env.server } };
      },
    });
    app.runInContext(ctx);
    const run = s => vm.runInContext(s, ctx);
    run(`state.currentId = 'n'; state.notes = [note]; mode = 'source';
      api = save; renderToc = updateSaveStatus = renderNoteList = renderTags = sortNotes = toast = noop;
      fillEditor = n => { $('#contentInput').value = n.content; };
      confirmDialog = async () => { if (!responses.length) throw Error('unexpected dialog'); return responses.shift(); };`);
    return {
      run,
      async restore(...answers) {
        ctx.responses.push(...answers);
        await run('maybeRestoreDraft(note)');
        await run('state.saveChain');
        assert.equal(ctx.responses.length, 0);
      },
      copies() {
        return JSON.parse(run("JSON.stringify([readStore(draftKey('local','n')),readStore(conflictKey('local','n'))])"));
      },
      edit() {
        run("$('#contentInput').value = '继续编辑'; state.dirty = true; state.editSeq++; writeDraftThrottled()");
        const timer = [...timers.values()].find(t => t.ms === 1000);
        assert.ok(timer);
        timer.fn();
      },
    };
  }
  return { env, openPage };
}

for (const chosen of [older, newer]) {
  const other = chosen === older ? newer : older;
  const pick = chosen === newer; // 较新的副本对应确认按钮
  test('断网恢复、刷新、继续编辑并保存：' + chosen.title, async () => {
    const { env, openPage } = fixture();
    let page = openPage();
    await page.restore(pick, false);
    assert.deepEqual(page.copies(), [chosen, other]);
    page = openPage();
    await page.restore('dismissed');
    assert.deepEqual(page.copies(), [chosen, other]);
    await page.restore(pick, false);
    page.edit();
    assert.equal(page.copies()[0].content, '继续编辑');
    assert.deepEqual(page.copies()[1], other);
    env.offline = false;
    await page.run('saveCurrent()');
    assert.equal(env.server.content, '继续编辑');
    assert.deepEqual(page.copies(), [null, other]);
    page = openPage();
    await page.restore(true);
    assert.equal(env.server.content, other.content);
    assert.equal(env.server.title, other.title);
    assert.deepEqual([...env.server.tags], other.tags);
  });

  test('断网时明确丢弃另一份，刷新仍可恢复所选版本：' + chosen.title, async () => {
    const { env, openPage } = fixture();
    await openPage().restore(pick, true);
    const page = openPage();
    assert.deepEqual(page.copies(), [chosen, null]);
    env.offline = false;
    await page.restore(true);
    assert.equal(env.server.content, chosen.content);
  });

  test('恢复时服务器返回版本冲突：' + chosen.title, async () => {
    const { env, openPage } = fixture();
    env.offline = false;
    env.conflict = true;
    await openPage().restore(pick, false);
    const [working, retained] = openPage().copies();
    assert.equal(working.content, chosen.content);
    assert.deepEqual(retained, other);
    assert.deepEqual(env.server, savedNote);
  });
}

test('记录选择失败时原有副本都能找回', async () => {
  const { env, openPage } = fixture();
  env.full = true;
  await openPage().restore(false);
  assert.deepEqual(openPage().copies(), [newer, older]);
});

test('刷新后改选另一份，下一次编辑只更新新选择的工作副本', async () => {
  const { openPage } = fixture();
  await openPage().restore(false, false);
  const page = openPage();
  await page.restore(true, false);
  assert.deepEqual(page.copies(), [newer, older]);
  page.edit();
  assert.equal(page.copies()[0].content, '继续编辑');
  assert.deepEqual(page.copies()[1], older);
});

for (const conflict of [false, true]) {
  test('另一页面改选后，旧保存响应不破坏保留副本：' + (conflict ? '冲突' : '成功'), async () => {
    const { env, openPage } = fixture();
    let entered, resume;
    const started = new Promise(resolve => { entered = resolve; });
    const release = new Promise(resolve => { resume = resolve; });
    env.beforeSave = () => { entered(); return release; };
    const pending = openPage().restore(true, false);
    await started;
    env.beforeSave = null;
    await openPage().restore(false, false);
    env.offline = false;
    env.conflict = conflict;
    resume();
    await pending;
    assert.deepEqual(openPage().copies(), [older, newer]);
  });
}

// ---------- 同步自 server 版报告-3：保存链修复回归（N4 / N5 / N6） ----------

test('报告-3 N4：冲突后继续输入，立即切换：新输入以服务器版本为基保存，不丢失', async () => {
  const { env, openPage } = fixture();
  env.offline = false;
  env.conflict = true;
  const page = openPage();
  page.edit(); // 第一次保存 → 409：修改留为草稿，编辑器重置为服务器版本，dirty=false
  await page.run('state.saveChain');
  // 用户在冲突提示后继续输入（不到 1 秒就要切换）
  page.run("$('#contentInput').value = '冲突后的新输入'; state.dirty = true; state.editSeq++;");
  env.conflict = false; // 他端不再变化
  const fr = await page.run('flushSave()'); // 切换前的冲刷
  assert.equal(fr.ok, true, '冲突后的新输入应以服务器新版本为基成功保存，不得因旧冲突被放行而丢失');
  assert.equal(env.server.content, '冲突后的新输入', '新输入已落服务器（叠加在服务器版本上）');
});

test('报告-3 N5：排队中的空保存不覆盖尚未消费的冲突状态', async () => {
  const { env, openPage } = fixture();
  env.offline = false;
  env.conflict = true;
  const page = openPage();
  page.edit(); // 第一次保存 → 409 冲突，dirty=false
  await page.run('state.saveChain');
  // 用户未再输入；第二次自动保存执行——无待存内容早退，不得覆盖冲突状态
  page.run('saveCurrent()');
  await page.run('state.saveChain');
  const fr = await page.run('flushSave()');
  assert.equal(fr.ok, false, '冲突不得被空保存吞掉');
  assert.equal(fr.conflict, true, 'flushSave 必须向导出/总结等调用方透传冲突（发布/导出前才能弹额外确认）');
});

test('报告-3 N6：保存失败后冲刷，自动重试被重新安排（取消导出后重试不丢失）', async () => {
  const { env, openPage } = fixture();
  env.offline = true;
  const page = openPage();
  page.edit(); // 编辑并触发自动保存 → 失败
  await page.run('state.saveChain');
  const fr = await page.run('flushSave()'); // 用户点导出等操作触发的冲刷（清掉旧重试定时器后重存）
  assert.equal(fr.ok, false, '保存失败应如实返回');
  assert.ok(page.run('!!state.saveTimer'), '失败后应重新安排自动重试定时器');
});

// ---------- 同步自 server 版报告-4：保存结果归属与版本一致性（N7 / N9） ----------

test('报告-4 N7：另一篇笔记的失败结果不作用于当前笔记（不弹假提示、不覆盖其草稿）', async () => {
  const { env, openPage } = fixture();
  env.offline = false;
  const page = openPage();
  // 模拟前一篇笔记 A 的失败结果残留（当前已切换到笔记 n=B）
  page.run("state.lastSaveResult = { ok: false, error: new Error('offline'), noteId: 'noteA' }");
  const fr = await page.run('flushSave()');
  assert.equal(fr.ok, true, 'A 的失败状态不得作用于 B：flushSave 应直接放行，调用方不会走失败确认覆盖 B 的草稿');
  // 同笔记的失败结果仍应透传
  page.run("state.lastSaveResult = { ok: false, error: new Error('offline'), noteId: 'n' }");
  const fr2 = await page.run('flushSave()');
  assert.equal(fr2.ok, false, '同笔记的失败结果仍应透传给调用方');
});

test('报告-4 N7：另一篇笔记的冲突结果同样不作用于当前笔记（N5 保护不回退）', async () => {
  const { env, openPage } = fixture();
  env.offline = false;
  const page = openPage();
  // 同笔记冲突 → flushSave 透传（N5 保护保留）
  page.run("state.lastSaveResult = { ok: true, conflict: true, noteId: 'n' }");
  const fr = await page.run('flushSave()');
  assert.equal(fr.conflict, true, '同笔记的冲突结果仍透传（N5 保护保留）');
  // 跨笔记冲突 → 丢弃
  page.run("state.lastSaveResult = { ok: true, conflict: true, noteId: 'noteA' }");
  const fr2 = await page.run('flushSave()');
  assert.equal(fr2.ok, true, '另一篇笔记的冲突结果不得作用于当前笔记');
});

test('报告-4 N9：笔记已不在列表时保存，内容备份为草稿而非假成功丢失', async () => {
  const { env, openPage } = fixture();
  env.offline = false;
  const page = openPage();
  // 模拟当前笔记已被其他设备删除：本地列表中已无该笔记，编辑器仍有未保存输入
  // （trashIdsSet 未设置时保存流程按「在回收站」保守处理，备份成功后放行）
  page.run("state.notes = []; state.dirty = true; $('#contentInput').value = '未保存输入';");
  const fr = await page.run('performSave({ silent: true })');
  assert.equal(fr.ok, true, '编辑器内容备份成功后放行（不再静默假成功丢内容）');
  assert.equal(page.run("(readStore(draftKey('local','n')) || {}).content"), '未保存输入', '编辑器内容已备份为本地草稿，恢复笔记后可找回');
  assert.equal(page.run('state.dirty'), false, '备份后不再反复触发保存/重试');
});

// ---------- 同步自 server 版报告-5/6：备份失败与彻底删除（N10 / N13） ----------

test('报告-5 N10：笔记已不在列表且草稿写入失败时，未保存状态不得被清除', async () => {
  const { env, openPage } = fixture();
  env.offline = false;
  env.full = true; // 浏览器存储写入失败
  const page = openPage();
  page.run("state.notes = []; state.dirty = true; $('#contentInput').value = '存储不足时的输入';");
  const fr = await page.run('performSave({ silent: true })');
  assert.equal(fr.ok, false, '备份失败应按失败处理');
  assert.equal(page.run('state.dirty'), true, '备份失败不得清除未保存状态——否则切换时不再确认，修改静默丢失');
});

test('报告-5 N10：备份失败后多次切换尝试，每次都需确认（取消后不得静默放行）', async () => {
  const { env, openPage } = fixture();
  env.offline = false;
  env.full = true;
  const page = openPage();
  page.run("state.notes = []; state.dirty = true; $('#contentInput').value = '存储不足时的输入';");
  const fr1 = await page.run('flushSave()');
  assert.equal(fr1.ok, false, '第一次切换尝试应返回失败（弹确认）');
  // 模拟用户取消（留在编辑器）后再次切换
  const fr2 = await page.run('flushSave()');
  assert.equal(fr2.ok, false, '用户取消后再次切换仍需确认，不得静默放行');
  assert.equal(page.run('state.dirty'), true, '未保存状态保留，直至用户明确放弃或存储可用');
});

test('报告-6 N13：彻底删除的笔记继续编辑，自动保存不清未保存状态、不误称可恢复', async () => {
  const { env, openPage } = fixture();
  env.offline = false;
  const page = openPage();
  // 彻底删除后：笔记不在列表、不在回收站（trashIdsSet 已同步移除）
  page.run("state.notes = []; state.trashIdsSet = new Set(); state.dirty = true; $('#contentInput').value = '彻底删除后的输入';");
  const fr = await page.run('performSave({ silent: true })');
  assert.equal(fr.ok, false, '彻底删除无可靠保存方式（草稿将随刷新清理），应按失败处理让切换前必经确认');
  assert.equal(page.run('state.dirty'), true, '没有可靠可恢复的保存结果前，保留新输入与未保存状态');
  // 对照：仍在回收站的笔记，备份成功后放行（既有 N9/N10 语义不回退）
  page.run("state.trashIdsSet = new Set(['n']); state.dirty = true; $('#contentInput').value = '回收站中的输入';");
  const fr2 = await page.run('performSave({ silent: true })');
  assert.equal(fr2.ok, true, '回收站中的笔记备份成功后放行');
  assert.equal(page.run('state.dirty'), false, '回收站备份成功才清除未保存状态');
});

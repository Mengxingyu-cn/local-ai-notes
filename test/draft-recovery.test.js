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

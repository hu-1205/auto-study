import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildExamAnswerPrompt,
  buildExamNavPrompt,
  formatExamDoneLine,
  mergeExamQueue,
  parseExamProgress,
  parseExamDoneUrls,
  parseQuizList,
  parseScore,
  removeCourseFromQuizList,
  shouldRetryExam,
  shouldVetoExamSubmit,
} from '../src/exam.ts';

describe('exam helpers', () => {
  it('parses score from result text', () => {
    assert.equal(parseScore('您的得分：88分'), 88);
    assert.equal(parseScore('成绩 59'), 59);
    assert.equal(parseScore('本次考试成绩:100'), 100);
    assert.equal(parseScore('score: 76'), 76);
    assert.equal(parseScore('考试通过，感谢作答'), null);
    assert.equal(parseScore('得分：888分'), null); // 超出 0~100 视为无效
    assert.equal(parseScore(''), null);
  });

  it('ignores pass-line / full-score / total-score numbers and prefers latest score', () => {
    // 实跑踩过的坑：说明页的"通过分数 60 分"被误读成成绩 60
    assert.equal(parseScore('通过分数 60分'), null);
    assert.equal(parseScore('总分 100分'), null);
    assert.equal(parseScore('满分：100分'), null);
    // 成绩页同时显示最高/本次时，取"本次"
    assert.equal(parseScore('最高成绩：60分 本次成绩：20分 正确率：60%'), 20);
  });

  it('decides whether to retry a low-score exam', () => {
    assert.equal(shouldRetryExam(59, 1, 60, 2), true);
    assert.equal(shouldRetryExam(60, 1, 60, 2), false); // 及格不重做
    assert.equal(shouldRetryExam(88, 1, 60, 2), false);
    assert.equal(shouldRetryExam(59, 2, 60, 2), false); // 次数用完
    assert.equal(shouldRetryExam(59, 1, 0, 2), false);  // 0 = 不重做
    assert.equal(shouldRetryExam(null, 1, 60, 2), true); // 分数读不到按未过处理
  });

  it('parses exam progress like 12/50', () => {
    assert.deepEqual(parseExamProgress('第 12/50 题'), { text: '12/50', current: 12, total: 50 });
    assert.deepEqual(parseExamProgress('答题进度 3/10'), { text: '3/10', current: 3, total: 10 });
    assert.equal(parseExamProgress('共 50 题'), null);
    assert.equal(parseExamProgress('51/50'), null); // 当前题不能大于总数
    assert.equal(parseExamProgress(''), null);
  });

  it('parses pending quiz list lines', () => {
    const courses = parseQuizList(
      '# 注释行\n课程A | https://a.com/x\n\n坏行没有分隔符\n课程B|https://b.com/y\n课程C | not-a-url',
    );
    assert.deepEqual(courses, [{ title: '课程A', url: 'https://a.com/x' }]);
  });

  it('extracts done exam urls from exam-done.txt content', () => {
    const urls = parseExamDoneUrls(
      '# 记录\n课程A | https://a.com/x | score=90 | attempts=1 | 2026-12-14\n坏行\n课程B | https://b.com/y | score=NA | attempts=0 | no-exam | 2026-12-14',
    );
    assert.deepEqual([...urls], ['https://a.com/x', 'https://b.com/y']);
  });

  it('removes a course line from the pending list while keeping comments and avoiding prefix collisions', () => {
    const content = '# 头注释\n课程A | https://a.com/x\n课程A2 | https://a.com/x1\n课程B | https://b.com/y\n';
    const { content: next, removed } = removeCourseFromQuizList(content, 'https://a.com/x');
    assert.equal(removed, true);
    assert.equal(next.includes('课程A | https://a.com/x'), false);
    assert.equal(next.includes('https://a.com/x1'), true);
    assert.equal(next.includes('b.com'), true);
    assert.equal(next.includes('# 头注释'), true);

    const again = removeCourseFromQuizList(next, 'https://a.com/x');
    assert.equal(again.removed, false);
  });

  it('vetoes premature submit based on answered/total stats, with selection-count fallback', () => {
    // 有答题统计时按"已答 < 总题数"拦截（实跑踩过的坑：答完 15 个勾选仍被当成没答完）
    assert.equal(shouldVetoExamSubmit({ answered: 2, total: 10 }, null, '点击交卷按钮'), true);
    assert.equal(shouldVetoExamSubmit({ answered: 5, total: 10 }, 15, '点击交卷'), true);
    assert.equal(shouldVetoExamSubmit({ answered: 10, total: 10 }, 15, '点击交卷'), false);

    // 小卷子（例如只有 3 题）：答完 3 题允许交卷，少于 3 题仍拦截
    assert.equal(shouldVetoExamSubmit({ answered: 3, total: 3 }, null, '点击交卷'), false);
    assert.equal(shouldVetoExamSubmit({ answered: 2, total: 3 }, null, '点击交卷'), true);

    // 统计不可用时退回勾选数兜底：几乎空白卷不许交
    assert.equal(shouldVetoExamSubmit(null, 4, '点击提交试卷'), true);
    assert.equal(shouldVetoExamSubmit(null, 12, '点击交卷'), false);

    // 非交卷点击或完全无法探测 -> 不拦截
    assert.equal(shouldVetoExamSubmit({ answered: 1, total: 10 }, null, '选择选项A'), false);
    assert.equal(shouldVetoExamSubmit(null, null, '点击交卷'), false);
  });

  it('formats exam-done line with scores, attempts and date', () => {
    // 一门课多个自测：分数按顺序用逗号列出，读不到的记 NA
    const line = formatExamDoneLine({ title: ' 课A ', url: 'https://a.com/x' }, [88, 92, null], 4);
    assert.match(line, /^课A \| https:\/\/a\.com\/x \| scores=88,92,NA \| attempts=4 \| \d{4}-\d{2}-\d{2}$/);

    const noScore = formatExamDoneLine({ title: '', url: 'https://b.com/y' }, [], 0, 'no-exam');
    assert.match(noScore, /^未命名课程 \| https:\/\/b\.com\/y \| scores=NA \| attempts=0 \| no-exam \| \d{4}-\d{2}-\d{2}$/);
  });

  it('merges fresh courses with pending backlog, fresh first and deduped', () => {
    const fresh = [{ title: 'A', url: 'https://a.com/x' }];
    const pending = 'B | https://b.com/y\nA | https://a.com/x\nC | https://c.com/z';
    const done = 'D | https://d.com/w | score=90 | attempts=1 | 2026-12-14';
    const queue = mergeExamQueue(fresh, pending, done);
    assert.deepEqual(queue, [
      { title: 'A', url: 'https://a.com/x' },
      { title: 'B', url: 'https://b.com/y' },
      { title: 'C', url: 'https://c.com/z' },
    ]);
  });

  it('merges queue skipping courses already in exam-done', () => {
    const pending = 'B | https://b.com/y\nC | https://c.com/z';
    const done = 'C | https://c.com/z | score=NA | attempts=0 | no-exam | 2026-12-14';
    assert.deepEqual(mergeExamQueue([], pending, done), [{ title: 'B', url: 'https://b.com/y' }]);
  });

  it('builds answer prompt enforcing mandatory answers and submit rules', () => {
    const auto = buildExamAnswerPrompt(true, { text: '3/50', current: 3, total: 50 });
    assert.match(auto, /绝不能空着/);
    assert.match(auto, /交卷/);
    assert.match(auto, /3\/50/);
    assert.match(auto, /一轮全部勾完/);
    // 清障规则：浮层先关、说明页先点开始考试
    assert.match(auto, /关闭按钮/);
    assert.match(auto, /开始考试 \/ 开始测试 \/ 继续学习/);

    const manual = buildExamAnswerPrompt(false, null);
    assert.match(manual, /不要点交卷/);
    assert.match(manual, /等待人工检查交卷/);
    // 误触交卷确认框时要点取消
    assert.match(manual, /取消 \/ 关闭/);

    // DOM 答题统计注入 + 交卷红线
    const withStats = buildExamAnswerPrompt(true, null, { answered: 3, total: 10 });
    assert.match(withStats, /已答 3 \/ 共 10 题/);
    assert.match(withStats, /还有未答题/);
    assert.match(withStats, /交卷红线/);

    const withFullStats = buildExamAnswerPrompt(true, null, { answered: 10, total: 10 });
    assert.match(withFullStats, /已全部作答/);
  });

  it('builds nav prompt describing exam entry rules', () => {
    const prompt = buildExamNavPrompt();
    assert.match(prompt, /自测/);
    assert.match(prompt, /多个「自测：测试」节点/);
    assert.match(prompt, /未找到自测节点/);
    assert.match(prompt, /scroll_down/);
    assert.match(prompt, /exam_done/);
    // 浮层清障与测试说明页进入规则
    assert.match(prompt, /先清障/);
    assert.match(prompt, /关闭按钮/);
    assert.match(prompt, /开放时间|开始考试/);
    // 目录高亮核对：预打开的说明页可能不是目标自测，必须核对后再进
    assert.match(prompt, /高亮/);
    assert.match(prompt, /核对目标/);
  });

  it('builds nav prompt with ordinal targeting and redo hint', () => {
    const redo = buildExamNavPrompt(2, true);
    assert.match(redo, /第 3 个还没完成的自测/);
    assert.match(redo, /重做 \/ 再考一次 \/ 重新测试/);
    assert.match(redo, /无重做机会/);

    const normal = buildExamNavPrompt(0, false);
    assert.match(normal, /第一个还没完成的自测/);
    assert.doesNotMatch(normal, /重做 \/ 再考一次/);
  });
});

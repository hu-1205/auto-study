import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseDecision } from '../src/vlm.ts';

describe('parseDecision', () => {
  it('parses standard JSON with 0~1000 normalized coordinates', () => {
    const d = parseDecision('{"action":"click","box":[400,500,600,500],"reason":"点击播放按钮"}');
    assert.equal(d.action, 'click');
    assert.deepEqual(d.point, { x: 640, y: 400 });
    assert.equal(d.reason, '点击播放按钮');
  });

  it('strips markdown code fences before JSON parsing', () => {
    const d = parseDecision('```json\n{"action":"course_done","box":[0,0,0,0],"reason":"全部完成"}\n```');
    assert.equal(d.action, 'course_done');
    assert.equal(d.point, undefined);
    assert.equal(d.reason, '全部完成');
  });

  it('extracts GLM native <|begin_of_box|> coordinates when JSON is malformed', () => {
    const d = parseDecision('我建议执行 click，坐标在 <|begin_of_box|>(100,200,300,400)<|end_of_box|>');
    assert.equal(d.action, 'click');
    // center = (200, 300) normalized -> x = 256, y = 240
    assert.deepEqual(d.point, { x: 256, y: 240 });
  });

  it('treats coordinates > 1000 as raw pixel coordinates and clamps to viewport', () => {
    const d = parseDecision('{"action":"click","box":[1200,780,1400,820],"reason":"边缘按钮"}');
    assert.equal(d.action, 'click');
    assert.deepEqual(d.point, { x: 1275, y: 795 });
  });

  it('downgrades click with [0,0,0,0] or missing box to wait', () => {
    const d = parseDecision('{"action":"click","box":[0,0,0,0],"reason":"看不清"}');
    assert.equal(d.action, 'wait');
    assert.equal(d.point, undefined);
    assert.match(d.reason, /本轮不点击/);
  });

  it('provides a default right-side point for scroll_down when box is missing', () => {
    const d = parseDecision('{"action":"scroll_down","reason":"向下滚动目录"}');
    assert.equal(d.action, 'scroll_down');
    assert.deepEqual(d.point, { x: 1100, y: 400 });
  });

  it('prioritizes login_expired when mentioned in fallback text', () => {
    const d = parseDecision('页面显示 login_expired，需要重新登录');
    assert.equal(d.action, 'login_expired');
  });

  it('falls back to wait on completely unrecognized output', () => {
    const d = parseDecision('不确定现在应该做什么');
    assert.equal(d.action, 'wait');
    assert.equal(d.point, undefined);
  });

  it('parses multi-target box (array of arrays) into multiple points', () => {
    // 多选题一轮勾多个选项：box 写成数组的数组
    const d = parseDecision(
      '{"action":"click","box":[[100,200,200,240],[300,400,400,440],[500,600,600,640]],"reason":"勾选ABD三个选项"}',
    );
    assert.equal(d.action, 'click');
    assert.equal(d.points?.length, 3);
    // 每个子框按 0~1000 归一化换算成 1280x800 像素中心点
    assert.deepEqual(d.points?.[0], { x: 192, y: 176 });
    assert.deepEqual(d.points?.[2], { x: 704, y: 496 });
    assert.equal(d.point, undefined);
  });

  it('keeps treating flat box as single point (not multi-target)', () => {
    const d = parseDecision('{"action":"click","box":[400,500,600,500],"reason":"单选A"}');
    assert.equal(d.points, undefined);
    assert.deepEqual(d.point, { x: 640, y: 400 });
  });
});

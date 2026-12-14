import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { dedupeCourses, formatPendingQuizLine, normalizeCourseUrl } from '../src/discover.ts';

describe('discover helpers', () => {
  it('normalizes relative and absolute http(s) URLs and rejects invalid hrefs', () => {
    const base = 'https://bjmu-kfkc.webtrn.cn/center/courses';
    assert.equal(normalizeCourseUrl('/course/123', base), 'https://bjmu-kfkc.webtrn.cn/course/123');
    assert.equal(
      normalizeCourseUrl('https://bjmu-kfkc.webtrn.cn/detail?id=9', base),
      'https://bjmu-kfkc.webtrn.cn/detail?id=9',
    );
    assert.equal(normalizeCourseUrl('', base), null);
    assert.equal(normalizeCourseUrl('#section', base), null);
    assert.equal(normalizeCourseUrl('javascript:void(0)', base), null);
    assert.equal(normalizeCourseUrl('mailto:test@example.com', base), null);
  });

  it('deduplicates courses by URL while keeping order and first non-empty title', () => {
    const deduped = dedupeCourses([
      { title: '', url: 'https://example.com/a' },
      { title: '课程 B', url: 'https://example.com/b' },
      { title: '课程 A', url: 'https://example.com/a' },
      { title: '课程 B 重复', url: 'https://example.com/b' },
    ]);
    assert.deepEqual(deduped, [
      { title: '课程 A', url: 'https://example.com/a' },
      { title: '课程 B', url: 'https://example.com/b' },
    ]);
  });

  it('formats pending-quiz lines with fallback title when empty', () => {
    assert.equal(
      formatPendingQuizLine({ title: '心血管新技术应用及护理', url: 'https://example.com/c1' }),
      '心血管新技术应用及护理 | https://example.com/c1',
    );
    assert.equal(
      formatPendingQuizLine({ title: '   ', url: 'https://example.com/c2' }),
      '未命名课程 | https://example.com/c2',
    );
  });
});

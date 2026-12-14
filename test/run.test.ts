import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MAX_NAV_STREAK,
  MAX_QUIZ_STREAK,
  MAX_VLM_STREAK,
  detectSectionChanged,
  formatTime,
  getStreakLimit,
  hashBuffer,
  isSectionEnded,
  parseList,
  type VideoState,
} from '../src/run.ts';

function makeVideo(overrides: Partial<VideoState> = {}): VideoState {
  return {
    found: true,
    paused: false,
    ended: false,
    currentTime: 30,
    duration: 300,
    playbackRate: 2,
    src: 'https://cdn.example.com/lesson-1.mp4',
    ...overrides,
  };
}

describe('run helpers', () => {
  it('formats seconds into mm:ss or h:mm:ss', () => {
    assert.equal(formatTime(0), '00:00');
    assert.equal(formatTime(65), '01:05');
    assert.equal(formatTime(3661), '1:01:01');
    assert.equal(formatTime(-1), '--:--');
    assert.equal(formatTime(Number.NaN), '--:--');
  });

  it('parses course list ignoring blank lines and comments', () => {
    const list = parseList(`
      # comment
      https://a.example.com/1

        # indented comment
      https://a.example.com/2  
    `);
    assert.deepEqual(list, ['https://a.example.com/1', 'https://a.example.com/2']);
  });

  it('detects section ended via ended flag or remaining time <= 1.5s', () => {
    assert.equal(isSectionEnded(makeVideo({ ended: true, currentTime: 100, duration: 300 })), true);
    assert.equal(isSectionEnded(makeVideo({ currentTime: 298.6, duration: 300 })), true);
    assert.equal(isSectionEnded(makeVideo({ currentTime: 298.0, duration: 300 })), false);
    assert.equal(isSectionEnded(makeVideo({ duration: 0, currentTime: 0 })), false);
    assert.equal(isSectionEnded(makeVideo({ found: false, ended: true })), false);
  });

  it('detects section change via currentSrc change even when currentTime increases', () => {
    const nextVideo = makeVideo({
      src: 'https://cdn.example.com/lesson-2.mp4',
      currentTime: 120, // resumed later than previous video's lastTime
    });
    assert.equal(detectSectionChanged(nextVideo, 45, 'https://cdn.example.com/lesson-1.mp4'), true);
  });

  it('detects section change via significant time rewind when src is unchanged or empty', () => {
    const rewound = makeVideo({ src: '', currentTime: 2 });
    assert.equal(detectSectionChanged(rewound, 120, ''), true);

    const slightJitter = makeVideo({ src: '', currentTime: 118 });
    assert.equal(detectSectionChanged(slightJitter, 120, ''), false);
  });

  it('returns differentiated circuit-breaker limits by task mode', () => {
    assert.equal(getStreakLimit('rescue'), MAX_VLM_STREAK);
    assert.equal(getStreakLimit('speed'), MAX_VLM_STREAK);
    assert.equal(getStreakLimit('quiz'), MAX_QUIZ_STREAK);
    assert.equal(getStreakLimit('next_section'), MAX_NAV_STREAK);
  });

  it('produces deterministic SHA-256 hashes for screenshot buffers', () => {
    const h1 = hashBuffer(Buffer.from('frame-a'));
    const h2 = hashBuffer(Buffer.from('frame-a'));
    const h3 = hashBuffer(Buffer.from('frame-b'));
    assert.equal(h1, h2);
    assert.notEqual(h1, h3);
    assert.equal(h1.length, 64);
  });
});

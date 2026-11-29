import { describe, expect, it } from 'vitest';
import { audioMime } from '../src/sound';

describe('声音文件的类型', () => {
  it('认得的类型原样用，别名换成统一的，认不出类型时按扩展名，都不行时不收', () => {
    expect(audioMime('audio/mpeg', 'a.mp3')).toBe('audio/mpeg');
    expect(audioMime('audio/mp3', 'a.mp3')).toBe('audio/mpeg');
    expect(audioMime('audio/x-m4a', 'a.m4a')).toBe('audio/mp4');
    expect(audioMime('audio/wave', 'a.wav')).toBe('audio/wav');
    // 录音：MediaRecorder 给的类型带着编码
    expect(audioMime('audio/webm;codecs=opus')).toBe('audio/webm');
    expect(audioMime('video/webm;codecs=opus')).toBe('audio/webm');
    expect(audioMime('', 'Voice.OGG')).toBe('audio/ogg');
    expect(audioMime('application/octet-stream', 'song.m4a')).toBe('audio/mp4');
    expect(audioMime('image/png', 'a.png')).toBeNull();
    expect(audioMime('', 'readme')).toBeNull();
  });
});

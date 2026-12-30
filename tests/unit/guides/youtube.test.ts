import { parseYouTubeId } from '../../../src/utils/youtube';

const ID = 'uZafAz6ysOI';

describe('parseYouTubeId', () => {
  it.each([
    ID,
    `https://www.youtube.com/watch?v=${ID}&t=10s`,
    `youtube.com/watch?v=${ID}`,
    `https://youtu.be/${ID}?si=abc`,
    `https://www.youtube.com/shorts/${ID}`,
    `https://www.youtube.com/live/${ID}`,
    `<iframe width="560" height="315" src="https://www.youtube.com/embed/${ID}?si=PIF" title="x" allowfullscreen></iframe>`,
    `//www.youtube-nocookie.com/embed/${ID}`,
  ])('TC-GUIDE-001 @regression reads the id from %s', (input) => {
    expect(parseYouTubeId(input)).toBe(ID);
  });

  it.each([
    '', 'hello', 'https://vimeo.com/123', `https://evil.example/embed/${ID}`, `https://youtube.com.evil.example/watch?v=${ID}`,
    `javascript:alert("${ID}")`, '<script>alert(1)</script>', '<iframe src="https://evil.example/x"></iframe>', null, 42,
  ])('TC-GUIDE-002 @regression refuses %s', (input) => {
    expect(parseYouTubeId(input)).toBeNull();
  });
});

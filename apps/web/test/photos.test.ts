import { beforeEach, describe, expect, it } from 'vitest';
import {
  PAGE_SIZE,
  parsePhoto,
  photoAssetName,
  photoCaption,
  PHOTO_PROVIDERS,
  allowedUrl,
  photoHosts,
  photoKey,
  photoKeys,
  photoProvider,
  providerReady,
  savePhotoKey,
} from '../src/photos/providers';

/** 测试里用的假浏览器存储 */
function fakeStorage(): void {
  const data = new Map<string, string>();
  (globalThis as unknown as { localStorage: Storage }).localStorage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
    clear: () => data.clear(),
    key: () => null,
    length: 0,
  } as unknown as Storage;
}

const provider = (id: string) => photoProvider(id)!;

describe('免费商用图片的几个源', () => {
  it('每个源都写全了：编号不重、要密钥的给了申请地址、许可说明有键、主机是 https 的域名', () => {
    const ids = PHOTO_PROVIDERS.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const p of PHOTO_PROVIDERS) {
      expect(p.name.length).toBeGreaterThan(0);
      expect(p.noteKey).toBe(`photos.source.${p.id}`);
      expect(p.hosts.length).toBeGreaterThan(0);
      for (const host of p.hosts) expect(host).toMatch(/^[a-z0-9.-]+$/);
      if (p.needsKey) expect(p.keyUrl).toMatch(/^https:\/\//);
      // 搜索地址是这个源自己的主机
      const { url } = p.request('cat', 1, 'KEY');
      expect(allowedUrl(url, p.hosts)).toBe(true);
    }
    // 桌面版的内容安全策略按这张表放行
    expect(photoHosts()).toContain('api.openverse.org');
    expect(photoHosts()).toContain('images.unsplash.com');
  });

  it('地址只认 https，而且主机要在白名单里（子域算，别人的域名不算）', () => {
    const hosts = ['pexels.com'];
    expect(allowedUrl('https://images.pexels.com/a.jpg', hosts)).toBe(true);
    expect(allowedUrl('https://pexels.com/a.jpg', hosts)).toBe(true);
    expect(allowedUrl('http://images.pexels.com/a.jpg', hosts)).toBe(false);
    expect(allowedUrl('https://evil-pexels.com/a.jpg', hosts)).toBe(false);
    expect(allowedUrl('https://pexels.com.evil.net/a.jpg', hosts)).toBe(false);
    expect(allowedUrl('javascript:alert(1)', hosts)).toBe(false);
    expect(allowedUrl('not a url', hosts)).toBe(false);
  });

  it('搜索地址：页码和每页多少张都夹在范围里，搜索词截短，密钥该在头里的不写进地址', () => {
    const openverse = provider('openverse').request('  猫  ', 0, '');
    expect(openverse.url).toContain('page=1');
    expect(openverse.url).toContain(`page_size=${PAGE_SIZE}`);
    expect(openverse.url).toContain('license=cc0%2Cpdm');
    expect(provider('openverse').request('x'.repeat(500), 99999, '').url).not.toContain('x'.repeat(201));
    const pexels = provider('pexels').request('cat', 2, 'SECRET');
    expect(pexels.url).not.toContain('SECRET');
    expect(pexels.headers).toEqual({ Authorization: 'SECRET' });
    expect(provider('unsplash').request('cat', 1, 'SECRET').headers?.Authorization).toBe('Client-ID SECRET');
    // Flickr 只搜这几种许可
    expect(provider('flickr').request('cat', 1, 'K').url).toContain('license=9%2C10%2C7');
  });

  it('Openverse：只留 CC0 和公有领域，图片地址按编号自己拼，不用返回里给的', () => {
    const id = '0b8f1c5e-9a51-4d0c-8a53-0c6f3f1f7a11';
    const page = provider('openverse').parse(
      {
        result_count: 7,
        page_count: 3,
        results: [
          {
            id,
            title: '猫',
            creator: '某人',
            license: 'cc0',
            width: 800,
            height: 600,
            foreign_landing_url: 'https://flickr.com/x',
          },
          { id: '11111111-1111-1111-1111-111111111111', license: 'by-sa', title: '不要这个' },
          { id: 'not-a-uuid', license: 'cc0' },
          null,
        ],
      },
      1,
    );
    expect(page.photos).toHaveLength(1);
    expect(page.photos[0]).toMatchObject({ provider: 'openverse', title: '猫', license: 'cc0', width: 800 });
    expect(page.photos[0]!.thumb).toBe(`https://api.openverse.org/v1/images/${id}/thumb/`);
    expect(page.photos[0]!.full).toContain('full_size=true');
    expect(page.total).toBe(7);
    expect(page.more).toBe(true);
    expect(provider('openverse').parse({ results: 'nope' }, 1).photos).toEqual([]);
    expect(provider('openverse').parse(null, 1).photos).toEqual([]);
  });

  it('Pixabay、Pexels、Unsplash：读出图片地址和作者；别人家的地址不要', () => {
    const pixabay = provider('pixabay').parse(
      {
        totalHits: 40,
        hits: [
          {
            id: 12,
            tags: 'cat, pet',
            user: '某人',
            webformatURL: 'https://pixabay.com/get/small.jpg',
            largeImageURL: 'https://pixabay.com/get/large.jpg',
            pageURL: 'https://pixabay.com/photos/12/',
            imageWidth: 1920,
            imageHeight: 1080,
          },
          // 图片地址指向别人家：整条不要
          { id: 13, webformatURL: 'https://evil.example/x.jpg' },
        ],
      },
      1,
    );
    expect(pixabay.photos).toHaveLength(1);
    expect(pixabay.photos[0]).toMatchObject({ provider: 'pixabay', creator: '某人', license: 'pixabay', width: 1920 });
    expect(pixabay.more).toBe(true);

    const pexels = provider('pexels').parse(
      {
        total_results: 100,
        next_page: 'https://api.pexels.com/v1/search?page=2',
        photos: [
          {
            id: 5,
            alt: 'a cat',
            photographer: 'Someone',
            width: 100,
            height: 50,
            url: 'https://www.pexels.com/photo/5/',
            src: { medium: 'https://images.pexels.com/m.jpg', large2x: 'https://images.pexels.com/l.jpg' },
          },
        ],
      },
      1,
    );
    expect(pexels.photos[0]).toMatchObject({ provider: 'pexels', full: 'https://images.pexels.com/l.jpg' });
    expect(pexels.more).toBe(true);

    const unsplash = provider('unsplash').parse(
      {
        total: 9,
        total_pages: 2,
        results: [
          {
            id: 'abc',
            description: 'a cat',
            width: 10,
            height: 20,
            urls: { small: 'https://images.unsplash.com/s.jpg', regular: 'https://images.unsplash.com/r.jpg' },
            links: {
              html: 'https://unsplash.com/p/abc',
              download_location: 'https://api.unsplash.com/photos/abc/download',
            },
            user: { name: 'Someone' },
          },
        ],
      },
      1,
    );
    // Unsplash 按条款要署名，插入时写进图片的名字
    expect(unsplash.photos[0]).toMatchObject({
      attribution: true,
      track: 'https://api.unsplash.com/photos/abc/download',
    });
    expect(photoAssetName(unsplash.photos[0]!)).toBe('a cat — Someone (UNSPLASH, Unsplash)');
  });

  it('Flickr、Wikimedia、史密森尼：只留可以免费商用的那些', () => {
    const flickr = provider('flickr').parse(
      {
        photos: {
          total: 3,
          pages: 2,
          photo: [
            {
              id: '111',
              owner: '42@N00',
              ownername: 'Someone',
              title: '猫',
              license: '9',
              url_m: 'https://live.staticflickr.com/m.jpg',
              url_l: 'https://live.staticflickr.com/l.jpg',
            },
            // 要署名的许可（CC BY）不要
            { id: '222', license: '4', url_m: 'https://live.staticflickr.com/m.jpg' },
          ],
        },
      },
      1,
    );
    expect(flickr.photos).toHaveLength(1);
    expect(flickr.photos[0]!.landing).toBe('https://www.flickr.com/photos/42@N00/111');

    const wikimedia = provider('wikimedia').parse(
      {
        query: {
          pages: {
            '1': {
              title: 'File:Cat.jpg',
              imageinfo: [
                {
                  url: 'https://upload.wikimedia.org/cat.jpg',
                  thumburl: 'https://upload.wikimedia.org/thumb.jpg',
                  descriptionurl: 'https://commons.wikimedia.org/wiki/File:Cat.jpg',
                  width: 4,
                  height: 2,
                  extmetadata: { LicenseShortName: { value: 'CC0' }, Artist: { value: '<a href="/x">某人</a>' } },
                },
              ],
            },
            // CC BY-SA 要署名、要同样许可，不放进来
            '2': {
              title: 'File:Dog.jpg',
              imageinfo: [
                {
                  url: 'https://upload.wikimedia.org/dog.jpg',
                  thumburl: 'https://upload.wikimedia.org/dogthumb.jpg',
                  extmetadata: { LicenseShortName: { value: 'CC BY-SA 4.0' } },
                },
              ],
            },
          },
        },
      },
      1,
    );
    expect(wikimedia.photos).toHaveLength(1);
    // 作者字段是一小段 HTML，标签去掉
    expect(wikimedia.photos[0]).toMatchObject({ title: 'Cat.jpg', creator: '某人', license: 'cc0' });

    const si = provider('smithsonian').parse(
      {
        response: {
          rowCount: 50,
          rows: [
            {
              id: 'edanmdm-saam_1947',
              title: '山',
              content: {
                freetext: { name: [{ label: 'Artist', content: '某人' }] },
                descriptiveNonRepeating: {
                  record_link: 'https://www.si.edu/object/x',
                  online_media: {
                    media: [
                      {
                        type: 'Images',
                        usage: { access: 'CC0' },
                        content: 'https://ids.si.edu/ids/deliveryService?id=x',
                        thumbnail: 'https://ids.si.edu/ids/deliveryService?id=x&max=400',
                      },
                    ],
                  },
                },
              },
            },
            // 不是 CC0 的不要
            {
              id: 'edanmdm-other',
              title: '有版权的',
              content: {
                descriptiveNonRepeating: {
                  online_media: {
                    media: [
                      { type: 'Images', usage: { access: 'Usage conditions apply' }, content: 'https://ids.si.edu/x' },
                    ],
                  },
                },
              },
            },
          ],
        },
      },
      1,
    );
    expect(si.photos).toHaveLength(1);
    expect(si.photos[0]).toMatchObject({ provider: 'smithsonian', title: '山', creator: '某人', license: 'cc0' });
    expect(si.more).toBe(true);
  });

  it('拖进来、存过的一张图片按规矩检查：源要认识，图片地址要在这个源的白名单里', () => {
    const good = {
      provider: 'pexels',
      id: '5',
      title: 'cat',
      creator: 'Someone',
      license: 'pexels',
      width: 10,
      height: 5,
      thumb: 'https://images.pexels.com/m.jpg',
      full: 'https://images.pexels.com/l.jpg',
      landing: 'https://www.pexels.com/photo/5/',
    };
    expect(parsePhoto(good)).toMatchObject({ provider: 'pexels', id: '5' });
    expect(parsePhoto({ ...good, provider: 'nope' })).toBeNull();
    expect(parsePhoto({ ...good, full: 'https://evil.example/x.jpg' })).toBeNull();
    expect(parsePhoto({ ...good, thumb: 'javascript:alert(1)' })).toBeNull();
    expect(parsePhoto({ ...good, id: '' })).toBeNull();
    expect(parsePhoto(null)).toBeNull();
    // 统计地址也要在白名单里（Unsplash 的）
    expect(parsePhoto({ ...good, track: 'https://evil.example/t' })?.track).toBeUndefined();
    expect(photoCaption(parsePhoto(good)!, 'Pexels 许可')).toBe('cat · Someone · Pexels 许可 · Pexels');
  });
});

describe('图片源的密钥', () => {
  beforeEach(() => fakeStorage());

  it('存、读、删；只认识得的源，太长的截短', () => {
    expect(photoKeys()).toEqual({});
    expect(providerReady(provider('pixabay'))).toBe(false);
    // 不要密钥的总是能用
    expect(providerReady(provider('openverse'))).toBe(true);
    savePhotoKey('pixabay', '  abc123  ');
    expect(photoKey('pixabay')).toBe('abc123');
    expect(providerReady(provider('pixabay'))).toBe(true);
    savePhotoKey('nope', 'x');
    expect(photoKeys().nope).toBeUndefined();
    savePhotoKey('pexels', 'y'.repeat(500));
    expect(photoKey('pexels')).toHaveLength(200);
    savePhotoKey('pixabay', '');
    expect(photoKey('pixabay')).toBe('');
  });

  it('存坏了当没有', () => {
    localStorage.setItem('shiba.photoKeys', 'not json');
    expect(photoKeys()).toEqual({});
    localStorage.setItem('shiba.photoKeys', '{"pixabay": 5}');
    expect(photoKeys()).toEqual({});
  });
});

/**
 * Component: Newznab test fixtures (invented hosts and keys; axios-shaped errors)
 * Documentation: documentation/phase3/newznab.md
 */

export const KEY = 'key-123';

export const CAPS = '<?xml version="1.0"?><caps><server title="Test Hydra" /><limits max="100" default="100" /></caps>';
export const feedXml = (items: string) =>
  `<?xml version="1.0"?><rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><title>t</title>${items}</channel></rss>`;
export const ITEM = `<item>
  <title>Author - Book [M4B]</title>
  <guid isPermaLink="true">http://hydra.test:5076/details/123456789012345678901</guid>
  <link>http://indexer-cdn.test/getnzb?id=123456789012345678901&amp;apikey=${KEY}</link>
  <comments>http://hydra.test:5076/details/123456789012345678901?apikey=${KEY}</comments>
  <pubDate>Mon, 01 Jan 2024 10:00:00 GMT</pubDate>
  <size>1000</size>
  <newznab:attr name="category" value="3030" />
  <newznab:attr name="guid" value="123456789012345678901" />
</item>`;

export function httpError(status: number, extra: Record<string, unknown> = {}) {
  return Object.assign(new Error(`Request failed with status code ${status}`), {
    isAxiosError: true,
    response: { status, headers: {} },
    config: { params: { apikey: KEY }, headers: { 'X-Test': 'h' } },
    ...extra,
  });
}

export function noAnswerError(code: string) {
  return Object.assign(new Error(`connect ${code} 10.0.0.1:5076`), {
    isAxiosError: true,
    code,
    config: { params: { apikey: KEY } },
  });
}

export const reply = (data: string) => ({ data, status: 200, headers: {} });

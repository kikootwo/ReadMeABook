/**
 * Component: Prowlarr RSS golden fixture (feeds with the parser's edge cases)
 * Documentation: documentation/phase3/prowlarr.md
 *
 * Hand-written Torznab feeds. The expected output in prowlarr-rss-golden.json was
 * captured from ProwlarrService.getRssFeed before the feed parser moved to
 * newznab-feed.ts, so the move can't change what Prowlarr RSS returns.
 */

/** Many items: attribute guid, numeric title, numeric guid, enclosure only, no link, attributed indexer */
export const GOLDEN_MULTI_ITEM_FEED = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed">
  <channel>
    <title>Prowlarr</title>
    <item>
      <title>Author A - Book One [M4B 64kbps]</title>
      <guid>https://tracker-a.test/details/101</guid>
      <prowlarrindexer>Indexer A</prowlarrindexer>
      <comments>https://tracker-a.test/details/101</comments>
      <pubDate>Mon, 01 Jan 2024 10:00:00 GMT</pubDate>
      <size>123456789</size>
      <link>http://prowlarr.test:9696/5/download?apikey=key-123&amp;link=abc</link>
      <torznab:attr name="seeders" value="12" />
      <torznab:attr name="peers" value="20" />
      <torznab:attr name="infohash" value="0123456789abcdef0123456789abcdef01234567" />
    </item>
    <item>
      <title>Author B - Book Two (MP3)</title>
      <guid isPermaLink="true">https://tracker-a.test/details/102</guid>
      <prowlarrindexer>Indexer A</prowlarrindexer>
      <pubDate>Tue, 02 Jan 2024 11:30:00 GMT</pubDate>
      <size>2048</size>
      <link>http://prowlarr.test:9696/5/download?link=def</link>
      <torznab:attr name="seeders" value="3" />
      <torznab:attr name="peers" value="1" />
    </item>
    <item>
      <title>1984</title>
      <guid>https://tracker-a.test/details/103</guid>
      <prowlarrindexer>Indexer A</prowlarrindexer>
      <pubDate>Wed, 03 Jan 2024 12:00:00 GMT</pubDate>
      <size>4096</size>
      <link>http://prowlarr.test:9696/5/download?link=ghi</link>
    </item>
    <item>
      <title>Author C - Book Four FLAC</title>
      <guid>104</guid>
      <prowlarrindexer id="7">Indexer B</prowlarrindexer>
      <pubDate>Thu, 04 Jan 2024 13:00:00 GMT</pubDate>
      <size>8192</size>
      <enclosure url="http://prowlarr.test:9696/7/download?link=jkl" length="8192" type="application/x-bittorrent" />
      <torznab:attr name="seeders" value="0" />
    </item>
    <item>
      <title>Author D - Book Five &amp; More &#233;dition</title>
      <guid>https://tracker-b.test/details/105</guid>
      <prowlarrindexer>Indexer B</prowlarrindexer>
      <pubDate>Fri, 05 Jan 2024 14:00:00 GMT</pubDate>
      <size>16384</size>
    </item>
    <item>
      <title>Author E - Book Six M4A</title>
      <guid>https://tracker-b.test/details/106</guid>
      <pubDate>Sat, 06 Jan 2024 15:00:00 GMT</pubDate>
      <link>  http://prowlarr.test:9696/7/download?link=mno  </link>
      <torznab:attr name="peers" value="4" />
    </item>
  </channel>
</rss>`;

/** One usenet item with a single attribute (item and attr are objects, not arrays) */
export const GOLDEN_SINGLE_ITEM_FEED = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed">
  <channel>
    <item>
      <title>Author F - Usenet Book 128kbps</title>
      <guid>https://usenet-a.test/details/abc</guid>
      <prowlarrindexer>Usenet A</prowlarrindexer>
      <pubDate>Sun, 07 Jan 2024 16:00:00 GMT</pubDate>
      <size>555</size>
      <link>http://prowlarr.test:9696/9/download?link=pqr</link>
      <torznab:attr name="category" value="3030" />
    </item>
  </channel>
</rss>`;

/** A Torznab error reply: Prowlarr RSS returns no results and does not throw */
export const GOLDEN_ERROR_FEED = '<?xml version="1.0" encoding="UTF-8"?><error code="100" description="Invalid API Key" />';

/** An HTML page instead of a feed: no results, no throw */
export const GOLDEN_HTML_FEED = '<!DOCTYPE html><html><head><title>Login</title></head><body><p>Sign in</p></body></html>';

export const GOLDEN_FEEDS = {
  multi: GOLDEN_MULTI_ITEM_FEED,
  single: GOLDEN_SINGLE_ITEM_FEED,
  error: GOLDEN_ERROR_FEED,
  html: GOLDEN_HTML_FEED,
} as const;

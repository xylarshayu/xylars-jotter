import { afterEach, describe, expect, it, vi } from "vitest"
import { checkUrl, unfurl, UnfurlError } from "../src/unfurl.ts"

describe("SSRF guard", () => {
  it.each([
    "file:///etc/passwd",
    "ftp://example.com/",
    "http://127.0.0.1/",
    "http://2130706433/",
    "http://0x7f.0.0.1/",
    "http://10.0.0.5/",
    "http://169.254.169.254/latest/meta-data/",
    "http://[::1]/",
    "http://[fd00::1]/",
    "http://localhost/",
    "http://printer.local/",
    "http://db.internal/",
    "http://intranet/",
    "http://user:pw@example.com/",
    "http://example.com:8080/",
  ])("blocks %s", (u) => {
    expect(() => checkUrl(u)).toThrow(UnfurlError)
  })

  it("allows ordinary public URLs", () => {
    expect(checkUrl("https://example.com/a?b=c").hostname).toBe("example.com")
  })
})

describe("unfurl", () => {
  afterEach(() => vi.restoreAllMocks())

  it("extracts OpenGraph metadata and inlines a small image", async () => {
    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input instanceof Request ? input.url : input)
      if (url === "https://example.com/post") {
        return new Response(
          `<html><head><title>Fallback</title>
           <meta property="og:title" content="Synthetic &amp; Title">
           <meta name="description" content="A synthetic description">
           <meta property="og:site_name" content="Example">
           <meta property="og:image" content="/img.png"></head><body>x</body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        )
      }
      if (url === "https://example.com/img.png")
        return new Response(png, { headers: { "content-type": "image/png" } })
      return new Response("no", { status: 404 })
    })
    const r = await unfurl("https://example.com/post")
    expect(r).toMatchObject({
      title: "Synthetic & Title",
      description: "A synthetic description",
      site: "Example",
    })
    expect(r.image).toMatch(/^data:image\/png;base64,/)
  })

  it("re-checks every redirect hop", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } }),
    )
    await expect(unfurl("https://example.com/r")).rejects.toMatchObject({ code: "ip_literal" })
  })

  it("does not inline SVG images", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input instanceof Request ? input.url : input)
      if (url.endsWith(".svg"))
        return new Response("<svg/>", { headers: { "content-type": "image/svg+xml" } })
      return new Response(
        `<meta property="og:image" content="https://example.com/x.svg"><title>T</title>`,
        {
          headers: { "content-type": "text/html" },
        },
      )
    })
    const r = await unfurl("https://example.com/")
    expect(r.title).toBe("T")
    expect(r.image).toBeUndefined()
  })

  describe("X posts (ADR-0029)", () => {
    // Recorded 2026-12-20 with this Worker's user agent: what X's oEmbed endpoint answers for
    // two well-known public posts, the page it serves for a post URL (no preview tags), and its
    // 404 for a post that doesn't exist.
    const embed = (handle: string, name: string, id: string, p: string) =>
      JSON.stringify({
        url: `https://x.com/${handle}/status/${id}`,
        author_name: name,
        author_url: `https://x.com/${handle}`,
        html:
          `<blockquote class="twitter-tweet"><p lang="en" dir="ltr">${p}</p>&mdash; ${name} ` +
          `(@${handle}) <a href="https://x.com/${handle}/status/${id}?ref_src=twsrc%5Etfw">` +
          `March 21, 2006</a></blockquote>\n\n`,
        width: 550,
        height: null,
        type: "rich",
        cache_age: "3153600000",
        provider_name: "X",
        provider_url: "https://x.com",
        version: "1.0",
      })
    const FIRST = embed("jack", "jack", "20", "just setting up my twttr")
    const SELFIE = embed(
      "TheEllenShow",
      "The Ellen Show",
      "440322224407314432",
      `If only Bradley&#39;s arm was longer. Best photo ever. ` +
        `<a href="https://x.com/hashtag/oscars?src=hash&amp;ref_src=twsrc%5Etfw">#oscars</a> ` +
        `<a href="http://t.co/C9U5NOtGap">pic.twitter.com/C9U5NOtGap</a>`,
    )
    // Made up, in the recorded shape: line breaks, a link and text that only looks like a tag.
    const LINES = embed(
      "synthetic_user",
      "Synthetic User",
      "1000000000000000001",
      `First line<br>Second line &lt;b&gt; &amp; more<br><br>` +
        `<a href="https://t.co/synthetic00">example.com/a-page</a>`,
    )
    const BLANK_PAGE = `<!DOCTYPE html><html dir="ltr" lang="en"><head><meta charset="utf-8" /><title>X</title></head><body></body></html>`
    const NOT_FOUND = `<!DOCTYPE html><html lang="en" class="dog"><head><title>X / ?</title></head><body><h1 id="header">Nothing to see here</h1></body></html>`

    const json = (body: string) =>
      new Response(body, { headers: { "content-type": "application/json; charset=utf-8" } })
    const html = (body: string, status = 200) =>
      new Response(body, { status, headers: { "content-type": "text/html;charset=utf-8" } })
    const oembed = (post: string) =>
      `https://publish.x.com/oembed?url=${encodeURIComponent(post)}&omit_script=1`

    /** Serves `routes` by exact URL and records each request. Anything else is a 404. */
    function serve(routes: Record<string, () => Response>) {
      const seen: { url: string; headers: Headers }[] = []
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = String(input instanceof Request ? input.url : input)
        seen.push({ url, headers: new Headers(init?.headers) })
        return routes[url]?.() ?? html("no", 404)
      })
      return seen
    }

    it("reads a post from the oEmbed endpoint, not the page", async () => {
      const seen = serve({ [oembed("https://x.com/jack/status/20")]: () => json(FIRST) })
      expect(await unfurl("https://x.com/jack/status/20")).toEqual({
        url: "https://x.com/jack/status/20",
        title: "jack (@jack) on X",
        description: "just setting up my twttr",
        site: "X",
      })
      expect(seen.map((r) => r.url)).toEqual([oembed("https://x.com/jack/status/20")])
      // It says what it is: no other company's crawler name.
      expect(seen[0]!.headers.get("user-agent")).toBe("Mozilla/5.0 (compatible; link-preview)")
    })

    it("strips tags and decodes entities in the post's text", async () => {
      serve({
        [oembed("https://x.com/TheEllenShow/status/440322224407314432")]: () => json(SELFIE),
        [oembed("https://x.com/synthetic_user/status/1000000000000000001")]: () => json(LINES),
      })
      expect(await unfurl("https://x.com/TheEllenShow/status/440322224407314432")).toMatchObject({
        title: "The Ellen Show (@TheEllenShow) on X",
        description:
          "If only Bradley's arm was longer. Best photo ever. #oscars pic.twitter.com/C9U5NOtGap",
      })
      expect(await unfurl("https://x.com/synthetic_user/status/1000000000000000001")).toEqual({
        url: "https://x.com/synthetic_user/status/1000000000000000001",
        title: "Synthetic User (@synthetic_user) on X",
        description: "First line Second line <b> & more example.com/a-page",
        site: "X",
      })
    })

    it.each([
      "https://twitter.com/jack/status/20",
      "https://www.twitter.com/jack/status/20",
      "https://mobile.twitter.com/jack/status/20?s=20&t=synthetic-share-token",
      "https://www.x.com/jack/status/20/photo/1",
      "https://mobile.x.com/jack/statuses/20",
      "http://x.com/jack/status/20#m",
    ])("asks for the post's plain address, whatever form the link has: %s", async (link) => {
      const seen = serve({ [oembed("https://x.com/jack/status/20")]: () => json(FIRST) })
      const r = await unfurl(link)
      expect(r.title).toBe("jack (@jack) on X")
      expect(r.url).toBe(link) // the link as saved
      expect(seen).toHaveLength(1) // and nothing of its query string went to X
    })

    it("takes the handle from the answer when the link has none", async () => {
      serve({ [oembed("https://x.com/i/status/20")]: () => json(FIRST) })
      expect((await unfurl("https://x.com/i/web/status/20")).title).toBe("jack (@jack) on X")
      expect((await unfurl("https://x.com/i/status/20")).title).toBe("jack (@jack) on X")
    })

    it("keeps to the length limits", async () => {
      serve({
        [oembed("https://x.com/jack/status/20")]: () =>
          json(embed("jack", "n".repeat(500), "20", "synthetic ".repeat(500))),
      })
      const r = await unfurl("https://x.com/jack/status/20")
      expect(r.title).toBe(`${"n".repeat(100)} (@jack) on X`)
      expect(r.description).toHaveLength(1000)
    })

    it("follows the endpoint's redirect, and re-checks the hop", async () => {
      // publish.twitter.com answers 301 to publish.x.com today; the endpoint may move again.
      const moved =
        "https://publish.twitter.com/oembed?url=https%3A%2F%2Fx.com%2Fjack%2Fstatus%2F20"
      const seen = serve({
        [oembed("https://x.com/jack/status/20")]: () =>
          new Response(null, { status: 301, headers: { location: moved } }),
        [moved]: () => json(FIRST),
      })
      expect((await unfurl("https://x.com/jack/status/20")).title).toBe("jack (@jack) on X")
      expect(seen.map((r) => r.url)).toEqual([oembed("https://x.com/jack/status/20"), moved])

      vi.restoreAllMocks()
      const blocked = serve({
        [oembed("https://x.com/jack/status/20")]: () =>
          new Response(null, { status: 301, headers: { location: "http://169.254.169.254/" } }),
        "https://x.com/jack/status/20": () => html(BLANK_PAGE),
      })
      expect(await unfurl("https://x.com/jack/status/20")).toEqual({
        url: "https://x.com/jack/status/20",
        title: "X",
        site: "x.com",
      })
      expect(blocked.map((r) => r.url)).not.toContain("http://169.254.169.254/")
    })

    it.each([
      ["a 404", () => html(NOT_FOUND, 404)],
      ["HTML with a 200", () => html(NOT_FOUND)],
      ["JSON that isn't an embed", () => json(`{"errors":[{"message":"synthetic"}]}`)],
      ["broken JSON", () => json(`{"author_name":"jack","html":"<blockquote`)],
      ["more than the size limit", () => json(embed("jack", "jack", "20", "x".repeat(70_000)))],
      [
        "a network error",
        () => {
          throw new TypeError("synthetic network failure")
        },
      ],
    ])("falls back to the page when oEmbed gives %s", async (_what, answer) => {
      const seen = serve({
        [oembed("https://x.com/jack/status/20")]: answer,
        "https://x.com/jack/status/20": () =>
          html(
            `<head><title>X</title><meta property="og:title" content="jack (@jack) on X">
             <meta property="og:description" content="just setting up my twttr"></head>`,
          ),
      })
      expect(await unfurl("https://x.com/jack/status/20")).toMatchObject({
        title: "jack (@jack) on X",
        description: "just setting up my twttr",
        site: "x.com",
      })
      expect(seen.map((r) => r.url)).toEqual([
        oembed("https://x.com/jack/status/20"),
        "https://x.com/jack/status/20",
      ])
    })

    it("asks for the page by the post's plain address too, when it falls back", async () => {
      const seen = serve({
        "https://x.com/jack/status/20": () => html(`<title>Synthetic page</title>`),
      })
      const r = await unfurl(
        "https://mobile.twitter.com/jack/status/20?s=20&t=synthetic-share-token",
      )
      expect(r).toEqual({
        url: "https://x.com/jack/status/20",
        title: "Synthetic page",
        site: "x.com",
      })
      expect(seen.map((q) => q.url)).toEqual([
        oembed("https://x.com/jack/status/20"),
        "https://x.com/jack/status/20",
      ])
    })

    it.each([
      "https://x.com/jack",
      "https://x.com/jack/with_replies",
      "https://x.com/home",
      "https://x.com/search?q=status%2F20",
      "https://x.com/jack/status/",
      "https://x.com/jack/status/abc",
      "https://help.x.com/jack/status/20",
      "https://notx.com/jack/status/20",
      "https://example.com/jack/status/20",
    ])("leaves %s on the normal path", async (link) => {
      const seen = serve({ [link]: () => html(`<title>Synthetic page</title>`) })
      expect((await unfurl(link)).title).toBe("Synthetic page")
      expect(seen.map((r) => r.url)).toEqual([link])
    })

    it("still refuses a URL the guard refuses, before any request", async () => {
      const seen = serve({})
      await expect(unfurl("https://x.com:8443/jack/status/20")).rejects.toMatchObject({
        code: "non_default_port",
      })
      await expect(unfurl("https://user:pw@x.com/jack/status/20")).rejects.toMatchObject({
        code: "credentials_in_url",
      })
      expect(seen).toEqual([])
    })
  })
})
